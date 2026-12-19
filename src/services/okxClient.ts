import { observedFundingRate } from "./fundingRateHistory";
import { installExecutionCostObserver } from "./executionCostEvidence";
import { parseMarkPrice } from "./markPriceObservation";
import { ProtectiveStopAlreadyExistsError, ProtectiveStopPositionMissingError, ProtectiveStopTriggerCrossedError } from "./protectiveStopConflict";
import { ExchangeReadUnavailableError, PositionSnapshotInvalidatedError } from "./exchangeReadFailure";
import { floorOrderQuantity, contractNumber, alignContractPrice, formatOrderDecimal } from "../utils/orderUtils";
import { OrderNotSubmittedError, TradingInstrumentUnavailableError, checkOrderBeforeSend } from "./orderSubmissionError";
import {confirmedOkxPriceRejection,ConfirmedOrderRejectedError} from './confirmedOrderRejection';
import { OrderLookupNotFoundError } from "./orderLookupNotFound";
import { exchangeDecimal } from "../utils/exchangeDecimal";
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
 * OKX API 客户端封装
 */
import * as crypto from "crypto";
import { recordOkxRead } from "./readProvenance";
import { okxExecutionFills, type ExecutionFillRange } from "./executionFills";
import { okxFundingPayments } from "./fundingPayments";
import { readOkxPositionHistory } from "./okxPositionHistory";
import { okxPendingOrderRisk } from "./pendingOrderRisk";
import { okxProtectiveStop } from "./protectiveStopDetails";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { createLogger } from "../utils/loggerUtils";
import { normalizeTakerVolume } from "../utils/rubikTakerVolume";
import { incMetric } from "../utils/metrics";
import { RISK_PARAMS } from "../config/riskParams";
import { getOkxWebSocketClient } from "./okxWebSocket";
import { exchangeRateLimiter, noteExchangeRateLimit, type ExchangeEndpointGroup } from "./exchangeRateLimiter";
import { getOkxRestBaseUrl, getOkxRestFallbackBaseUrls } from "./okxEndpointConfig";
import { okxFetch } from "./okxHttpFetch";

const logger = createLogger({
  name: "okx-client",
  level: "info",
});

function classifyOkxEndpoint(endpoint: string, method: string): ExchangeEndpointGroup {
  if (endpoint.includes("/market/tickers")) return "ticker";
  if (endpoint.includes("/public/instruments")) return "exchangeInfo";
  if (endpoint.includes("/market/candles") || endpoint.includes("/market/history-candles")) return "candles";
  if (endpoint.includes("/market/books")) return "orderbook";
  if (endpoint.includes("/public/funding-rate")) return "funding";
  if (endpoint.includes("/public/open-interest")) return "openInterest";
  if (endpoint.includes("/account/") || endpoint.includes("/positions")) return "account";
  if (method.toUpperCase() === "GET" && (
    endpoint === "/api/v5/trade/orders-pending" ||
    endpoint === "/api/v5/trade/orders-algo-pending" ||
    endpoint === "/api/v5/trade/order" ||
    endpoint === "/api/v5/trade/order-algo" ||
    endpoint === "/api/v5/trade/orders-algo-history"
  ))
    return "pendingOrders";
  if (endpoint.includes("/trade/")) return "trading";
  return "other";
}

function isOkxPublicEndpoint(endpoint: string): boolean {
  return endpoint.includes("/api/v5/public/")
    || endpoint.includes("/api/v5/market/")
    || endpoint.includes("/api/v5/rubik/");
}

function isUsdtSwapInstId(instId: unknown): boolean {
  return String(instId || "").toUpperCase().endsWith("-USDT-SWAP");
}

const OKX_TRANSIENT_ERROR_CODES = new Set(["50001", "50004", "50026"]);

class OkxOrderDetailsBusyError extends ExchangeReadUnavailableError {
  constructor() { super("OKX GET /api/v5/trade/order: Systems are busy (code: 50013)"); }
}

function isReadOnlyMethod(method: string): boolean {
  return method.toUpperCase() === "GET";
}

function isOkxTransientReadError(method: string, httpStatus: number, code: unknown): boolean {
  if (!isReadOnlyMethod(method)) return false;
  const normalizedCode = String(code || "");
  return httpStatus >= 500 || OKX_TRANSIENT_ERROR_CODES.has(normalizedCode);
}

function getRetryDelayMs(headers: Pick<Headers, "get"> | undefined, attempt: number, baseMs: number): number {
  const retryAfterHeader = headers?.get("Retry-After");
  if (retryAfterHeader) {
    const retryAfterSeconds = Number.parseFloat(retryAfterHeader);
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 && retryAfterSeconds < 60) {
      return Math.min(retryAfterSeconds * 1000, 5000);
    }
  }
  return baseMs * Math.pow(2, attempt) + Math.floor(Math.random() * Math.max(100, Math.floor(baseMs / 2)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function buildOkxDetailedError(data: unknown): string {
  const record = isRecord(data) ? data : {};
  let detailedError = String(record.msg || "Unknown OKX error");
  const rows = Array.isArray(record.data) ? record.data : [];
  if (rows.length > 0) {
    const firstError = rows[0];
    if (isRecord(firstError) && firstError.sMsg) {
      detailedError = `${detailedError} - ${firstError.sMsg} (sCode: ${firstError.sCode})`;
    }
  }
  return detailedError;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class OkxClient {
  async placeProtectiveStop(contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string): Promise<string> {
    const rows = await this.request("POST", "/api/v5/trade/order-algo", undefined, {
      instId: this.toOkxContract(contract), tdMode: "cross", side: side === "long" ? "sell" : "buy",
      posSide: side, ordType: "conditional", closeFraction: "1",
      slTriggerPx: formatOrderDecimal(triggerPrice), slTriggerPxType: "mark", slOrdPx: "-1",
      ...(clientOrderId ? { algoClOrdId: clientOrderId } : {}),
    });
    if (!rows[0]?.algoId || (rows[0].sCode && rows[0].sCode !== "0")) throw new Error(`OKX 保护单失败: ${rows[0]?.sMsg || "missing algoId"}`);
    return String(rows[0].algoId);
  }

  /** Discover exchange-side coverage after restart or a lost local pointer. */
  async findProtectiveStop(contract: string, side: "long" | "short") {
    const instId = this.toOkxContract(contract), ids = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 20; page++) {
      const rows = await this.request("GET", "/api/v5/trade/orders-algo-pending", { instId, ordType: "conditional", limit: "100", after });
      if (!Array.isArray(rows)) throw new Error("OKX 保护单列表格式无效");
      for (const row of rows) {
        if (row.instId !== instId) throw new Error("OKX 保护单列表合约不一致");
        if (row.posSide === side && row.closeFraction === "1") {
          const id = exchangeIdentifier(row.algoId);
          if (ids.has(id)) throw new Error("OKX 保护单分页重复");
          ids.add(id);
        }
      }
      if (rows.length < 100) break;
      const next = exchangeIdentifier(rows.at(-1)?.algoId);
      if (next === after || page === 19) throw new Error("OKX 保护单列表未完整核验");
      after = next;
    }
    if (ids.size > 1) throw new Error("OKX 同方向全仓保护单不唯一");
    if (!ids.size) return null;
    const details = await this.getProtectiveStop(contract, [...ids][0]);
    if (!details || details.side !== side || !details.closeAll) throw new Error("OKX 已有全仓保护单详情无法核验");
    return details.active ? details : null;
  }

  /** Tighten the existing order in place; a rejected amendment must not cancel coverage. */
  async amendProtectiveStop(contract: string, orderId: string, side: "long" | "short", price: number, requestId: string) {
    const current = await this.getProtectiveStop(contract, orderId);
    if (!current?.active || current.side !== side || !current.closeAll || !current.reduceOnly || !current.markPrice || !current.stopMarket ||
        !Number.isFinite(price) || price <= 0 || !current.triggerPrice || (side === "long" ? price < current.triggerPrice : price > current.triggerPrice))
      throw new Error("OKX 原单不满足保留保护并收紧止损的条件");
    const rows = await this.request("POST", "/api/v5/trade/amend-algos", undefined, {
      instId: this.toOkxContract(contract), algoId: orderId, reqId: requestId, cxlOnFail: false,
      newSlTriggerPx: formatOrderDecimal(price), newSlTriggerPxType: "mark", newSlOrdPx: "-1",
    }, undefined, side);
    if (!Array.isArray(rows) || rows.length !== 1 || String(rows[0].algoId) !== orderId || rows[0].sCode !== "0")
      throw new Error("OKX 原生止损改单未确认，保留原单等待核对");
  }

  async isProtectiveStopOpen(contract: string, orderId: string): Promise<boolean> {
    return (await this.getProtectiveStop(contract, orderId))?.active === true;
  }

  async getProtectiveStop(contract: string, orderId: string) {
    const rows = await this.request("GET", "/api/v5/trade/order-algo", { algoId: orderId });
    const details = okxProtectiveStop(rows, contract, orderId);
    if (details) return details;
    // A missing detail receipt (including 51603) does not prove cancellation.
    // Query history by exact algoId; never infer a terminal state from an empty list.
    // https://www.okx.com/docs-v5/en/#order-book-trading-algo-trading-get-algo-order-history
    const scope = { ordType: "conditional", instId: this.toOkxContract(contract) };
    const history = await this.request("GET", "/api/v5/trade/orders-algo-history", { ...scope, algoId: orderId });
    const exact = okxProtectiveStop(history, contract, orderId);
    if (exact) return exact;
    // The exact index can temporarily lag after a trigger. Read one page per terminal state.
    for (const state of ["effective", "canceled", "order_failed"]) {
      const rows = await this.request("GET", "/api/v5/trade/orders-algo-history", { ...scope, state, limit: "20" });
      if (!Array.isArray(rows)) throw new Error("OKX 保护单历史列表格式异常");
      const matches = rows.filter(row => row?.algoId === orderId);
      if (matches.some(row => row.state !== state)) throw new Error("OKX 保护单历史状态不一致");
      const terminal = okxProtectiveStop(matches, contract, orderId);
      if (terminal) return terminal;
    }
    return null;
  }

  async cancelProtectiveStop(contract: string, orderId: string): Promise<void> {
    const rows = await this.request("POST", "/api/v5/trade/cancel-algos", undefined, [{ instId: this.toOkxContract(contract), algoId: orderId }]);
    if (rows[0]?.sCode && rows[0].sCode !== "0") throw new Error(`OKX 撤销保护单失败: ${rows[0].sMsg}`);
  }
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly passphrase: string;
  private readonly baseUrl: string;
  private readonly isTestnet: boolean;
  private readonly useWebSocket: boolean;
  private readonly useWsCandles: boolean;
  private positionModeSet: boolean = false;
  private feeCache: Map<string, { maker: number; taker: number; ts: number }> = new Map();
  private contractListCache: { ts: number; contracts: Set<string>; inflight?: Promise<Set<string>> } | null = null;
  private get contractListTtlMs(): number { return Number.parseInt(process.env.OKX_CONTRACT_LIST_TTL_MS || "600000") || 600000; }
  private readonly validateContracts: boolean = process.env.OKX_VALIDATE_CONTRACTS !== "false";
  private invalidContractLogAt: Map<string, number> = new Map();
  // 中文注释：WS 降级日志限流（按合约），避免频繁警告刷屏
  private lastWsDowngradeLog: Map<string, number> = new Map();
  private readonly wsDowngradeLogIntervalMs: number = 5000;

  constructor(
    apiKey: string,
    apiSecret: string,
    passphrase: string,
    useTestnet = process.env.OKX_USE_TESTNET === "true",
    useWebSocket = process.env.OKX_USE_WEBSOCKET !== "false",
  ) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.passphrase = passphrase;
    
    // 中文注释：OKX 测试网与正式网共用域名，通过 header 区分；允许通过环境变量覆盖并提供备用域名回退
    this.baseUrl = getOkxRestBaseUrl();
    
    // 根据环境变量决定使用测试网还是正式网
    this.isTestnet = useTestnet;
    installExecutionCostObserver(this, {exchange: "okx", testnet: useTestnet, apiKey});
    
    // 是否使用 WebSocket 获取行情数据（默认开启）
    this.useWebSocket = useWebSocket;
    // 是否使用 WebSocket 订阅 K 线（默认关闭，避免通道不一致导致报错与限流）
    this.useWsCandles = process.env.OKX_WS_CANDLES_ENABLED === "true";
    
    if (this.isTestnet) {
      logger.info("使用 OKX 测试网 (x-simulated-trading: 1)");
    } else {
      logger.info("使用 OKX 正式网");
    }

    if (this.useWebSocket) {
      logger.info("使用 WebSocket 获取行情数据");
      // 初始化 WebSocket 连接
      this.initWebSocket();
    } else {
      logger.info("使用 REST API 获取行情数据");
    }

    logger.info("OKX API 客户端初始化完成");
  }

  /**
   * 初始化 WebSocket 连接
   */
  private async initWebSocket(): Promise<void> {
    try {
      const wsClient = getOkxWebSocketClient();
      await wsClient.connect();
      logger.info("WebSocket 连接初始化成功");
    } catch (error) {
      logger.error("WebSocket 连接初始化失败:", error);
      // 不抛出错误，允许降级到 REST API
    }
  }

  /**
   * 生成 OKX API 签名
   */
  private sign(timestamp: string, method: string, requestPath: string, body: string = ""): string {
    const message = timestamp + method + requestPath + body;
    const hmac = crypto.createHmac("sha256", this.apiSecret);
    hmac.update(message);
    return hmac.digest("base64");
  }

  /**
   * 发送 HTTP 请求
   */
  private async request(
    method: string,
    endpoint: string,
    params?: Record<string, any>,
    body?: Record<string, any>,
    beforeSend?: () => void | Promise<void>,
    protectiveAmendSide?: "long" | "short",
  ): Promise<any> {
    const isPublicEndpoint = isOkxPublicEndpoint(endpoint);
    
    // 构建查询字符串
    let queryString = "";
    if (params && Object.keys(params).length > 0) {
      queryString = "?" + new URLSearchParams(
        Object.entries(params).reduce((acc, [key, value]) => {
          if (value !== undefined && value !== null) {
            acc[key] = String(value);
          }
          return acc;
        }, {} as Record<string, string>)
      ).toString();
    }
    
    const requestPath = endpoint + queryString;
    const bodyStr = body ? JSON.stringify(body) : "";
    
    // 构建请求头
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (!isPublicEndpoint) {
      headers["OK-ACCESS-KEY"] = this.apiKey;
      headers["OK-ACCESS-PASSPHRASE"] = this.passphrase;
    }
    
    // 中文注释：OKX 公共行情/公共资料接口在模拟盘下仍使用公共市场数据，不附加模拟盘头，避免 instruments 返回空列表。
    if (this.isTestnet && !isPublicEndpoint) {
      headers["x-simulated-trading"] = "1";
    }
    
    let url = this.baseUrl + requestPath;
    // 中文注释：备用域名列表（用于 ENOTFOUND/DNS 问题时回退）
    const fallbackHosts = getOkxRestFallbackBaseUrls();
    
    const methodUpper = method.toUpperCase();
    const endpointGroup = classifyOkxEndpoint(endpoint, methodUpper);
    // A write timeout is an unknown execution, not evidence that retrying is safe.
    const maxRetries = methodUpper === "GET" ? 3 : 0;
    let lastError: any;
    for (let i = 0; i <= maxRetries; i++) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await exchangeRateLimiter.acquire("okx", endpointGroup);
        await checkOrderBeforeSend(beforeSend);
        if (!isPublicEndpoint) {
          const timestamp = new Date().toISOString();
          headers["OK-ACCESS-TIMESTAMP"] = timestamp;
          headers["OK-ACCESS-SIGN"] = this.sign(timestamp, method, requestPath, bodyStr);
        }
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(), 10000);
        const readStartedAt = Date.now();
        const response = await okxFetch(url, {
          method,
          headers,
          body: bodyStr || undefined,
          signal: controller.signal,
        });
        let data: Record<string, unknown>;
        try {
          // Headers do not complete a request: keep the deadline through body consumption.
          try { data = await response.json() as Record<string, unknown>; }
          finally { clearTimeout(timeout); }
        } catch (jsonError) {
          if (isOkxTransientReadError(methodUpper, response.status, "") && i < maxRetries) {
            const delayMs = getRetryDelayMs(response.headers, i, 600);
            logger.warn(`OKX 只读请求返回非JSON临时故障(HTTP ${response.status})，延迟 ${delayMs}ms 后重试 ${i + 1}/${maxRetries}: ${method} ${endpoint}`);
            incMetric(`okx_retries:${endpoint}:http_${response.status}`);
            await sleep(delayMs);
            continue;
          }
          if (isOkxTransientReadError(methodUpper, response.status, ""))
            throw new ExchangeReadUnavailableError(`OKX GET ${endpoint}: HTTP ${response.status}，服务暂时不可用（非 JSON 响应）`);
          throw jsonError;
        }
        const responseCode = String(data?.code ?? "");
        if (methodUpper === "GET") recordOkxRead({url,path:endpoint,publicEndpoint:isPublicEndpoint,testnet:this.isTestnet,
          startedAt:readStartedAt,receivedAt:Date.now(),status:response.status,code:responseCode,instrument:params?.instId});
        if (this.isTestnet && methodUpper === "GET" && endpoint === "/api/v5/trade/order" && responseCode === "50013")
          throw new OkxOrderDetailsBusyError();
        // 针对 429/50011 的限流处理：遵循 Retry-After 或指数退避后重试
        const isRateLimited = response.status === 429 || responseCode === "50011";
        if (isRateLimited && i < maxRetries) {
          noteExchangeRateLimit(endpointGroup, `HTTP ${response.status}/code ${responseCode}`, "okx");
          const delayMs = getRetryDelayMs(response.headers, i, 600);
          logger.warn(`命中限流(HTTP ${response.status}/code ${responseCode}), 延迟 ${delayMs}ms 后重试 ${i + 1}/${maxRetries}: ${method} ${endpoint}`);
          incMetric(`okx_retries:${endpoint}:${responseCode || response.status}`);
          await sleep(delayMs);
          continue;
        }
        // 中文注释：OKX 50001/5xx 属于交易所临时不可用；只对 GET 自动重试，避免写操作重复委托。
        const isTransientReadFailure = responseCode !== "0" && isOkxTransientReadError(methodUpper, response.status, responseCode);
        if (isTransientReadFailure && i < maxRetries) {
          const delayMs = getRetryDelayMs(response.headers, i, 700);
          logger.warn(`OKX 临时不可用(HTTP ${response.status}/code ${responseCode})，延迟 ${delayMs}ms 后重试 ${i + 1}/${maxRetries}: ${method} ${endpoint}`);
          incMetric(`okx_retries:${endpoint}:${responseCode || response.status}`);
          await sleep(delayMs);
          continue;
        }
        // 指定保护单明确不存在时返回无详情，不把它作为终态凭据。
        // 新建保护单须查到 live；清理须查到终态。权限、网络及其他业务错误继续上抛。
        if (response.status === 200 && responseCode === "51603" && methodUpper === "GET" &&
          ((endpoint === "/api/v5/trade/order-algo" && (params?.algoId || params?.algoClOrdId)) ||
            (endpoint === "/api/v5/trade/orders-algo-history" && params?.algoId && params?.instId &&
              params?.ordType === "conditional" && !params?.state && Array.isArray(data.data) && data.data.length === 0))) return [];
        if (response.status === 200 && responseCode === "51603" && methodUpper === "GET"
          && endpoint === "/api/v5/trade/order" && params?.instId && params?.clOrdId && !params?.ordId)
          throw new OrderLookupNotFoundError("okx", this.toGateContract(params.instId), params.clOrdId);
        // 其他业务错误：抛出
        if (responseCode !== "0") {
          const rejected=confirmedOkxPriceRejection(response.status,methodUpper,endpoint,body,data);
          if(rejected)throw rejected;
          if (protectiveAmendSide && response.status === 200 && responseCode === "1" &&
              methodUpper === "POST" && endpoint === "/api/v5/trade/amend-algos" && body?.cxlOnFail === false &&
              Array.isArray(data.data) && data.data.length === 1) {
            const [item] = data.data;
            const code = protectiveAmendSide === "long" ? "51304" : "51302";
            if (item?.sCode === code && item.algoId === body.algoId &&
                (item.reqId === "" || item.reqId === body.reqId))
              throw new ProtectiveStopTriggerCrossedError(code);
          }
          if (response.status === 200 && responseCode === "1" && methodUpper === "POST" && endpoint === "/api/v5/trade/order-algo" &&
              Array.isArray(data.data) && data.data.length === 1 && !data.data[0]?.algoId) {
            if (data.data[0]?.sCode === "51088") throw new ProtectiveStopAlreadyExistsError();
            if (data.data[0]?.sCode === "51023" && data.data[0]?.algoId === "" &&
                body?.ordType === "conditional" && body?.closeFraction === "1" && body?.slTriggerPxType === "mark" &&
                body?.slOrdPx === "-1" && typeof body?.algoClOrdId === "string" && body.algoClOrdId &&
                (data.data[0]?.algoClOrdId === "" || data.data[0]?.algoClOrdId === body.algoClOrdId) &&
                ((body.posSide === "long" && body.side === "sell") || (body.posSide === "short" && body.side === "buy"))) {
              throw new ProtectiveStopPositionMissingError();
            }
            const code = data.data[0]?.sCode;
            if (data.data[0]?.algoId === "" && body?.ordType === "conditional" && body?.slTriggerPxType === "mark" &&
                body?.closeFraction === "1" && body?.slOrdPx === "-1" &&
                (data.data[0]?.algoClOrdId == null || data.data[0].algoClOrdId === "" || data.data[0].algoClOrdId === body.algoClOrdId) &&
                ((code === "51304" && body?.posSide === "long" && body?.side === "sell") ||
                 (code === "51302" && body?.posSide === "short" && body?.side === "buy"))) {
              throw new ProtectiveStopTriggerCrossedError(code);
            }
          }
          const detailedError = buildOkxDetailedError(data);
          if (methodUpper === "GET" && (isTransientReadFailure || isRateLimited))
            throw new ExchangeReadUnavailableError(`OKX GET ${endpoint}: ${detailedError} (HTTP ${response.status}, code: ${responseCode})`);
          // 中文注释：对已知可能不可用的端点（Rubik 持仓多空比）降级日志级别
          const isKnown404Endpoint = (response.status === 404 || responseCode === "404") && endpoint.includes("/api/v5/rubik/stat/contracts/long-short-position-ratio");
          const logFn2 = (endpoint.includes("account/trade-fee") || isKnown404Endpoint) ? logger.warn : logger.error;
          logFn2(`OKX API 错误响应: ${method} ${endpoint}`, {
            requestBody: bodyStr ? JSON.parse(bodyStr) : undefined,
            responseCode,
            responseMsg: data.msg,
            responseData: data.data,
            httpStatus: response.status,
          });
          incMetric(`okx_errors:${endpoint}:${responseCode}`);
          throw new Error(`OKX API Error: ${detailedError} (code: ${responseCode})`);
        }
        return data.data;
      } catch (error: any) {
        clearTimeout(timeout);
        lastError = error;
        const isNetworkError =
          error?.name === "TypeError" ||
          (typeof error?.message === "string" && error.message.includes("fetch failed")) ||
          error?.name === "AbortError" ||
          (typeof error?.message === "string" && error.message.includes("socket disconnected"));
        // 中文注释：DNS/ENOTFOUND回退到备用域名
        const causeText = `${error?.cause?.code || ""} ${error?.cause?.message || ""}`;
        const errorText = `${error?.message || ""} ${causeText}`;
        const isDnsError = errorText.includes("ENOTFOUND") || errorText.includes("getaddrinfo");
        if (isDnsError && methodUpper === "GET") {
          const alt = fallbackHosts.shift();
          if (alt) {
            const old = url;
            url = alt + requestPath;
            logger.warn(`DNS解析失败，切换备用域名: ${old} -> ${url}`);
            continue;
          }
        }
        if (isNetworkError && i < maxRetries) {
          const delay = 400 * Math.pow(2, i) + Math.floor(Math.random() * 200);
          logger.warn(`请求失败，网络重试 ${i + 1}/${maxRetries}: ${method} ${endpoint} - ${error.name || "Error"}: ${error.message || "unknown"}`);
          await sleep(delay);
          continue;
        }
        if (error instanceof ExchangeReadUnavailableError || (methodUpper === "GET" && (isNetworkError || isDnsError))) {
          const unavailable = error instanceof ExchangeReadUnavailableError ? error
            : new ExchangeReadUnavailableError(`OKX GET ${endpoint}: ${error.name || "Error"}: ${error.message || "network unavailable"}`);
          logger.warn(`OKX 只读查询暂不可用，已结束本轮重试: ${unavailable.message}`);
          incMetric(`okx_errors:${endpoint}:read_unavailable`);
          throw unavailable;
        }
        // 中文注释：Rubik 持仓多空比端点在部分环境返回 404，降级为警告
        const isKnown404 = (typeof error?.message === "string" && error.message.includes("Not Found")) && endpoint.includes("/api/v5/rubik/stat/contracts/long-short-position-ratio");
        const logFn = (endpoint.includes("account/trade-fee") || isKnown404) ? logger.warn : logger.error;
        logFn(`OKX API 请求失败: ${method} ${endpoint}`, error);
        incMetric(`okx_errors:${endpoint}:request_failed`);
        throw error;
      }
    }
    logger.error(`OKX API 请求失败（${maxRetries}次重试）: ${method} ${endpoint}`, lastError);
    throw lastError;
  }

  /**
   * 将 Gate 格式的合约名转换为 OKX 格式
   * Gate: BTC_USDT -> OKX: BTC-USDT-SWAP
   */
  private toOkxContract(gateContract: string): string {
    const raw = String(gateContract || "").trim().toUpperCase();
    if (raw.endsWith("-USDT-SWAP")) return raw;
    if (raw.endsWith("_USDT")) return `${raw.replace("_USDT", "")}-USDT-SWAP`;
    if (raw.endsWith("-USDT")) return `${raw.replace("-USDT", "")}-USDT-SWAP`;
    return `${raw}-USDT-SWAP`;
  }

  private async getCachedOkxContracts(): Promise<Set<string>> {
    const now = Date.now();
    if (
      this.contractListCache &&
      now - this.contractListCache.ts < this.contractListTtlMs &&
      this.contractListCache.contracts.size > 0
    ) {
      return this.contractListCache.contracts;
    }

    if (this.contractListCache?.inflight) {
      return this.contractListCache.inflight;
    }

    const inflight = (async () => {
      const data = await this.request("GET", "/api/v5/public/instruments", {
        instType: "SWAP",
      });
      const source = (data || []).some((inst: any) => isUsdtSwapInstId(inst?.instId))
        ? data
        : await this.request("GET", "/api/v5/market/tickers", { instType: "SWAP" });
      const contracts = new Set<string>(
        (source || [])
          .map((inst: any) => String(inst?.instId || "").toUpperCase())
          .filter((instId: string) => isUsdtSwapInstId(instId)),
      );
      this.contractListCache = { ts: Date.now(), contracts };
      return contracts;
    })();

    this.contractListCache = {
      ts: this.contractListCache?.ts || 0,
      contracts: this.contractListCache?.contracts || new Set<string>(),
      inflight,
    };

    try {
      return await inflight;
    } finally {
      if (this.contractListCache?.inflight === inflight) {
        delete this.contractListCache.inflight;
      }
    }
  }

  private async assertContractExists(contract: string, instId: string): Promise<void> {
    if (!this.validateContracts) return;
    let contracts: Set<string>;
    try {
      contracts = await this.getCachedOkxContracts();
    } catch (error) {
      logger.warn(`OKX 合约列表校验失败，继续直接请求行情: ${contract}`, error as any);
      return;
    }
    if (contracts.has(instId)) return;

    const now = Date.now();
    const lastLog = this.invalidContractLogAt.get(instId) || 0;
    if (now - lastLog > 60000) {
      logger.warn(`OKX 不存在该 USDT 永续合约，跳过请求: ${contract} -> ${instId}`);
      this.invalidContractLogAt.set(instId, now);
    }

    throw new Error(`OKX API Error: Instrument ID doesn't exist. (code: 51001, instId: ${instId})`);
  }

  /**
   * 将 OKX 格式的合约名转换为 Gate 格式
   * OKX: BTC-USDT-SWAP -> Gate: BTC_USDT
   */
  private toGateContract(okxContract: string): string {
    const symbol = okxContract.replace("-USDT-SWAP", "");
    return `${symbol}_USDT`;
  }

  /** Public instruments describe the main market; only this private read uses the trading account/environment. */
  async assertTradingInstrumentAvailable(contract: string): Promise<void> {
    const instId = this.toOkxContract(contract);
    try {
      const rows = await this.request("GET", "/api/v5/account/instruments", { instType: "SWAP" });
      if (!Array.isArray(rows) || rows.some(row => !row || typeof row.instId !== "string" || !row.instId.trim()))
        throw new Error("当前账户可交易合约响应无效");
      const matches = rows.filter(row => row.instId === instId);
      if (matches.length > 1 || (matches.length === 1 && (typeof matches[0].state !== "string" || !matches[0].state.trim())))
        throw new Error("当前账户可交易合约状态响应无效");
      if (!matches.length || matches[0].state !== "live")
        throw new TradingInstrumentUnavailableError(`当前${this.isTestnet ? "模拟盘" : "正式盘"}账户不支持交易或合约未开放: ${instId}`);
    } catch (error) {
      // This is a GET before any order dispatch, never a reinterpretation of a failed POST.
      throw new OrderNotSubmittedError(error);
    }
  }

  /**
   * 获取合约ticker价格（带重试机制）
   * 优先使用 WebSocket，失败时降级到 REST API
   */
  async getFuturesMarkPrice(contract: string) {
    const began=Date.now(),instId=this.toOkxContract(contract);
    const rows=await this.request("GET","/api/v5/public/mark-price",{instType:"SWAP",instId});
    if(!Array.isArray(rows)||rows.length!==1)throw new Error("OKX 标记价响应数量无效");
    return parseMarkPrice("okx",this.isTestnet?"testnet":"live",contract,rows[0],began);
  }

  async getFuturesTicker(contract: string, retries: number = 2): Promise<any> {
    const instId = this.toOkxContract(contract);
    await this.assertContractExists(contract, instId);
    
    // 尝试使用 WebSocket
    if (this.useWebSocket) {
      try {
        const wsClient = getOkxWebSocketClient();
        // 中文注释：若 WS 处于禁用冷却期，直接跳过 WS，避免产生重复告警
        if (!wsClient.isWebSocketConnected()) {
          if (typeof (wsClient as any).isWebSocketDisabled === "function" && wsClient.isWebSocketDisabled()) {
            const last = this.lastWsDowngradeLog.get(contract) || 0;
            const now = Date.now();
            if (now - last > this.wsDowngradeLogIntervalMs) {
              logger.warn(`WS 处于禁用冷却期，跳过连接，直接使用 REST: ${contract}`);
              this.lastWsDowngradeLog.set(contract, now);
            } else {
              logger.debug(`WS 冷却中，直接使用 REST: ${contract}`);
            }
            throw new Error("WS 暂时禁用");
          }
          await wsClient.connect();
        }
        
        // 检查缓存
        let ticker = wsClient.getCachedTicker(instId);
        
        if (!ticker) {
          // 订阅并等待数据
          await wsClient.subscribe("tickers", instId);
          ticker = await wsClient.waitForTicker(instId, 3000);
        }
        
        if (ticker) {
          // 转换为 Gate 格式的返回值
          return {
            contract,
            last: ticker.last,
            markPrice: ticker.idxPx, // OKX 使用 idxPx 作为指数价格
            indexPrice: ticker.idxPx,
            high24h: ticker.high24h,
            low24h: ticker.low24h,
            volume24h: ticker.vol24h,
            changePercentage: ((parseFloat(ticker.last) - parseFloat(ticker.open24h)) / parseFloat(ticker.open24h) * 100).toFixed(2),
          };
        }
      } catch (error) {
        const last = this.lastWsDowngradeLog.get(contract) || 0;
        const now = Date.now();
        if (now - last > this.wsDowngradeLogIntervalMs) {
          logger.warn(`WebSocket 获取 ${contract} 价格失败，降级到 REST API:`, error);
          this.lastWsDowngradeLog.set(contract, now);
        } else {
          logger.debug(`WS 获取 ${contract} 失败，使用 REST`);
        }
      }
    }
    
    // 降级到 REST API
    let lastError: any;
    for (let i = 0; i <= retries; i++) {
      try {
        const data = await this.request("GET", "/api/v5/market/ticker", {
          instId,
        });
        
        if (!data || data.length === 0) {
          throw new Error("No ticker data returned");
        }
        
        const ticker = data[0];
        
        // 转换为 Gate 格式的返回值
        return {
          contract,
          last: ticker.last,
          markPrice: ticker.idxPx, // OKX 使用 idxPx 作为指数价格
          indexPrice: ticker.idxPx,
          high24h: ticker.high24h,
          low24h: ticker.low24h,
          volume24h: ticker.vol24h,
          changePercentage: ((parseFloat(ticker.last) - parseFloat(ticker.open24h)) / parseFloat(ticker.open24h) * 100).toFixed(2),
        };
      } catch (error) {
        lastError = error;
        if (i < retries) {
          logger.warn(`获取 ${contract} 价格失败，重试 ${i + 1}/${retries}...`);
          await new Promise(resolve => setTimeout(resolve, 300 * (i + 1)));
        }
      }
    }
    
    logger.error(`获取 ${contract} 价格失败（${retries}次重试）:`, lastError);
    throw lastError;
  }

  /**
   * 获取合约K线数据（带重试机制）
   * K线数据使用 REST API 获取，因为需要获取历史数据
   */
  async getFuturesCandles(
    contract: string,
    interval: string = "5m",
    limit: number = 100,
    retries: number = 2,
    range?: { startTime?: number; endTime?: number }
  ): Promise<any[]> {
    const instId = this.toOkxContract(contract);
    await this.assertContractExists(contract, instId);
    
    // 转换时间周期格式: Gate (5m) -> OKX (5m)
    // OKX 支持: 1m, 3m, 5m, 15m, 30m, 1H, 2H, 4H, 6H, 12H, 1D, 1W, 1M
    let bar = interval;
    if (interval === "1h") bar = "1H";
    else if (interval === "4h") bar = "4H";
    else if (interval === "1d") bar = "1D";

    if (range?.startTime || range?.endTime || limit > 300) {
      const desiredLimit = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 100)));
      const startTime = Number.isFinite(range?.startTime) ? Math.floor(Number(range?.startTime)) : 0;
      let cursorEnd = Number.isFinite(range?.endTime) ? Math.floor(Number(range?.endTime)) : Date.now();
      const out: any[] = [];
      let lastRangeError: any;
      for (let page = 0; page < Math.ceil(desiredLimit / 300) + 2 && out.length < desiredLimit && cursorEnd > startTime; page++) {
        for (let i = 0; i <= retries; i++) {
          try {
            const data = await this.request("GET", "/api/v5/market/history-candles", {
              instId,
              bar,
              limit: Math.min(300, desiredLimit - out.length),
              after: String(cursorEnd),
            });
            const mapped = (data || []).map((candle: string[]) => ({
              t: parseInt(candle[0]) / 1000,
              o: candle[1],
              h: candle[2],
              l: candle[3],
              c: candle[4],
              v: candle[5],
              sum: candle[7],
              confirm: candle[8],
            }));
            const filtered = mapped.filter((c: any) => {
              const ts = Number(c.t) * 1000;
              return ts >= startTime && ts <= cursorEnd;
            });
            out.push(...filtered);
            const oldestMs = Math.min(...mapped.map((c: any) => Number(c.t) * 1000).filter((n: number) => Number.isFinite(n)));
            cursorEnd = Number.isFinite(oldestMs) && oldestMs < cursorEnd ? oldestMs - 1 : startTime;
            break;
          } catch (error) {
            lastRangeError = error;
            if (i < retries) {
              logger.warn(`OKX历史K线分页获取 ${contract} ${bar} 失败，重试 ${i + 1}/${retries}...`);
              await new Promise(resolve => setTimeout(resolve, 300 * (i + 1)));
            }
          }
        }
        if (lastRangeError && out.length === 0) throw lastRangeError;
      }
      const byTs = new Map<number, any>();
      for (const candle of out) byTs.set(Number(candle.t), candle);
      return Array.from(byTs.values()).sort((a: any, b: any) => Number(a.t) - Number(b.t)).slice(-desiredLimit);
    }

    // 可选：优先使用 WebSocket 缓存/订阅，降低 REST API 请求频率
    if (!range?.startTime && !range?.endTime && this.useWebSocket && this.useWsCandles) {
      try {
        const wsClient = getOkxWebSocketClient();
        let wsCandles = wsClient.getCachedCandles(instId, bar);
        if (!wsCandles || wsCandles.length === 0) {
          await wsClient.subscribe(`candle${bar}`, instId);
          wsCandles = await wsClient.waitForCandles(instId, bar, 3000);
        }
        if (wsCandles && wsCandles.length > 0) {
          const mapped = wsCandles.map((candle: string[]) => ({
            t: parseInt(candle[0]) / 1000,
            o: candle[1],
            h: candle[2],
            l: candle[3],
            c: candle[4],
            v: candle[5],
            sum: candle[7],
            confirm: candle[8],
          }));
          mapped.sort((a: any, b: any) => a.t - b.t);
          return mapped.slice(-Math.min(limit, 300));
        }
      } catch (wsError) {
        logger.warn(`WebSocket 获取 ${contract} ${bar} K线失败，降级到 REST API:`, wsError as any);
      }
    }
    
    // K线数据直接使用 REST API，避免 WebSocket 复杂性
    // WebSocket 主要用于实时 ticker 推送
    let lastError: any;
    for (let i = 0; i <= retries; i++) {
      try {
        const data = await this.request("GET", "/api/v5/market/candles", {
          instId,
          bar,
          limit: Math.min(limit, 300), // OKX 最大 300
        });
        
        // OKX K线格式: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
        // 转换为 Gate 格式: {t, o, h, l, c, v, sum}
        return data.map((candle: string[]) => ({
          t: parseInt(candle[0]) / 1000, // OKX 返回毫秒时间戳
          o: candle[1],
          h: candle[2],
          l: candle[3],
          c: candle[4],
          v: candle[5],
          sum: candle[7], // volCcyQuote
          confirm: candle[8],
        })).reverse(); // OKX 返回倒序，需要反转
      } catch (error) {
        lastError = error;
        if (i < retries) {
          logger.warn(`获取 ${contract} K线数据失败，重试 ${i + 1}/${retries}...`);
          await new Promise(resolve => setTimeout(resolve, 300 * (i + 1)));
        }
      }
    }
    
    logger.error(`获取 ${contract} K线数据失败（${retries}次重试）:`, lastError);
    throw lastError;
  }

  /**
   * 获取账户余额（重试统一由 request 管理）
   */
  async getFuturesAccount(_retries: number = 2): Promise<any> {
    // request() owns the bounded GET retry budget; do not multiply it here.
    const data = await this.request("GET", "/api/v5/account/balance");
    
    if (!data || data.length === 0) {
      throw new Error("No account data returned");
    }
    
    const account = data[0];
    const usdtDetail = account.details?.find((d: any) => d.ccy === "USDT");

    if (!usdtDetail) {
      throw new Error("USDT account not found");
    }

    // 统一语义：total 不含未实现盈亏（与 Gate 对齐）
    const uplSum = account.details.reduce((sum: number, d: any) => sum + parseFloat(d.upl || "0"), 0);
    return {
      currency: "USDT",
      total: usdtDetail.cashBal ?? (usdtDetail.eq ? (parseFloat(usdtDetail.eq) - uplSum).toString() : "0"),
      available: usdtDetail.availBal, // 可用保证金
      positionMargin: usdtDetail.frozenBal, // 持仓占用保证金
      orderMargin: usdtDetail.ordFrozen || "0", // 挂单占用保证金
      unrealisedPnl: uplSum.toString(),
    };
  }

  /**
   * 获取当前全部持仓（重试统一由 request 管理）
   */
  private positionsCache?: { data: any[]; ts: number };
  private positionsInFlight: Promise<any[]> | null = null;
  private positionsGeneration = 0;
  private positionsReadSequence = 0;
  private invalidatePositionsCache(): void {
    this.positionsGeneration++;
    this.positionsCache = undefined;
    this.positionsInFlight = null;
  }

  private async submitPositionOrder(endpoint: string, body: Record<string, unknown>, beforeSend?: () => void | Promise<void>): Promise<any> {
    this.invalidatePositionsCache();
    try { return await this.request("POST", endpoint, undefined, body, beforeSend); }
    finally {
      // A timeout can follow a fill. Invalidate on every outcome, without replaying the write.
      this.invalidatePositionsCache();
    }
  }

  async getPositions(_retries: number = 2, options?: { forceRefresh?: boolean }): Promise<any[]> {
    const now = Date.now();
    const TTL = 1500; // 短TTL，避免并发抖动导致的频繁请求
    const forceRefresh = options?.forceRefresh === true;
    if (!forceRefresh && this.positionsCache && (now - this.positionsCache.ts) < TTL) {
      return this.positionsCache.data;
    }
    if (!forceRefresh && this.positionsInFlight) {
      return this.positionsInFlight;
    }
    const generation = this.positionsGeneration;
    const sequence = ++this.positionsReadSequence;
    // Once verification starts, its failure must not resurrect the previous snapshot.
    this.positionsCache = undefined;
    const task = (async () => {
      const data = await this.request("GET", "/api/v5/account/positions", { instType: "SWAP" });
      if (generation !== this.positionsGeneration)
        throw new PositionSnapshotInvalidatedError("OKX 持仓查询期间发生下单，旧快照已失效，需重新核验持仓");
      if (!Array.isArray(data)) throw new Error("OKX 持仓响应格式异常，无法确认账户仓位");
      for (const row of data) {
        if (!row || !["string", "number"].includes(typeof row.pos) || String(row.pos).trim() === "" ||
            !Number.isFinite(Number(row.pos)) || typeof row.instId !== "string" || !row.instId.trim())
          throw new Error("OKX 持仓响应数量或合约无效，不能当作空仓");
      }
      if (data.length > 0) {
        logger.info(`OKX 原始持仓数据 (${data.length} 个):`,
          data.slice(0, 3).map((p: any) => ({ instId: p.instId, pos: p.pos, posSide: p.posSide, avgPx: p.avgPx, notionalUsd: p.notionalUsd, margin: p.margin, lever: p.lever }))
        );
      }
      const filteredPositions = data
        .filter((p: any) => {
          // 中文注释：持仓查询必须返回交易所所有非零仓位，不能受交易白名单影响。
          return parseFloat(p.pos || "0") !== 0;
        })
        .map((p: any) => {
          const gateContract = this.toGateContract(p.instId);
          let size = parseFloat(p.pos || "0");
          if (p.posSide === "short") size = -size;
          const notionalUsd = parseFloat(p.notionalUsd || "0");
          const leverage = parseFloat(p.lever || "1");
          const marginValue = notionalUsd / leverage;
          const result = {
            contract: gateContract,
            size: size.toString(),
            positionSide: p.posSide,
            leverage: p.lever,
            entryPrice: p.avgPx,
            markPrice: p.markPx,
            liqPrice: p.liqPx || "0",
            unrealisedPnl: p.upl,
            realisedPnl: p.realizedPnl || "0",
            margin: marginValue.toString(),
            notionalUsd: p.notionalUsd,
          };
          logger.debug(`持仓转换: ${gateContract}`, { 原始notionalUsd: p.notionalUsd, 杠杆: leverage, 计算保证金: marginValue, 未实现盈亏: p.upl });
          return result;
        });
      if (sequence === this.positionsReadSequence)
        this.positionsCache = { data: filteredPositions, ts: Date.now() };
      return filteredPositions;
    })();
    this.positionsInFlight = task;
    try {
      const res = await task;
      return res;
    } finally {
      if (this.positionsInFlight === task) this.positionsInFlight = null;
    }
  }

  /**
   * 设置持仓模式（单向/双向）
   */
  async setPositionMode(posMode: "long_short_mode" | "net_mode" = "long_short_mode"): Promise<void> {
    // 如果已经设置过，跳过
    if (this.positionModeSet) {
      return;
    }
    
    try {
      logger.info(`设置持仓模式为: ${posMode}`);
      
      const data = await this.request("POST", "/api/v5/account/set-position-mode", undefined, {
        posMode,
      });
      
      logger.info("持仓模式设置成功");
      this.positionModeSet = true;
    } catch (error: any) {
      // 如果已经设置过，可能会报错，这是正常的
      if (error.message.includes("Position mode is already") || 
          error.message.includes("59120") || // OKX 错误码：持仓模式已存在
          error.message.includes("59121")) { // OKX 错误码：有持仓时不能修改
        logger.info("持仓模式已经设置，跳过");
        this.positionModeSet = true;
      } else if (error.message.includes("59000") || error.message.includes("Setting failed")) {
        // 59000：需要先取消挂单、关闭持仓、停止交易机器人
        // 为避免后续重复尝试而产生噪声，直接标记为已设置，后续不再尝试修改
        logger.warn("持仓模式修改被拒绝（可能存在挂单或持仓），后续不再尝试");
        this.positionModeSet = true;
      } else {
        logger.warn(`设置持仓模式失败:`, error.message);
        // 不抛出异常，允许继续下单尝试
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
  }): Promise<any> {
    const instId = this.toOkxContract(params.contract);
    
    // 验证 size 参数
    if (params.size === 0 || !Number.isFinite(params.size)) {
      throw new OrderNotSubmittedError(`Invalid order size: ${params.size}. Size must be a non-zero finite number.`);
    }
    
    try {
      // 首次下单前确保持仓模式已设置（双向持仓）
      // 这个调用会被缓存，不会重复设置
      if (!params.reduceOnly) await this.assertTradingInstrumentAvailable(params.contract);
      if (!params.reduceOnly) await this.setPositionMode("long_short_mode");
      const contractInfo = await this.getContractInfo(params.contract);
      if(params.price!==undefined&&(!Number.isFinite(params.price)||params.price<0))throw new OrderNotSubmittedError("Invalid order price");
      const market=!(params.price&&params.price>0);
      const lotSize = contractNumber(contractInfo.lotSize);
      const minSize = contractNumber(contractInfo.orderSizeMin);
      const maximum=contractNumber(market?contractInfo.marketOrderSizeMax:contractInfo.orderSizeMax);
      if(!Number.isFinite(lotSize)||lotSize<=0||!Number.isFinite(minSize)||minSize<=0||!Number.isFinite(maximum)||maximum<minSize)throw new OrderNotSubmittedError("合约数量步长、最小数量或订单类型上限无效");
      const normalizedAbsSize = floorOrderQuantity(Math.abs(params.size), lotSize, maximum);

      if (!params.reduceOnly && Number.isFinite(minSize) && minSize > 0 && normalizedAbsSize < minSize) {
        throw new OrderNotSubmittedError("下单数量低于最小值；不能自动增量突破批准预算");
      }
      if (!Number.isFinite(normalizedAbsSize) || normalizedAbsSize <= 0) {
        if (params.reduceOnly && Math.abs(params.size) > 0) {
          const posSide = params.size > 0 ? "short" : "long";
          const clOrdId = params.clientOrderId ?? `c${crypto.randomBytes(12).toString("hex")}`;
          // This endpoint has no quantity limit. Only a fresh, exact whole-side
          // position may authorize it; never use it for a logical position slice.
          if (!market || Math.abs(params.size) >= lotSize || Math.abs(params.size) > maximum || !/^[a-zA-Z0-9]{1,32}$/.test(clOrdId)) {
            throw new OrderNotSubmittedError("尾量全平需要市价、有效客户端标识及低于步长的完整仓位");
          }
          try {
            const positions = await this.request("GET", "/api/v5/account/positions", { instId });
            if (!Array.isArray(positions) || positions.some((p: any) =>
              p?.instId !== instId || !["long", "short"].includes(p.posSide) ||
              !["cross", "isolated"].includes(p.mgnMode) ||
              typeof p.pos !== "string" || !p.pos.trim() || !Number.isFinite(Number(p.pos)) || Number(p.pos) < 0)) {
              throw new Error("尾量全平仓位数据无效或不是双向持仓");
            }
            const active = positions.filter((p: any) => p.posSide === posSide && Number(p.pos) > 0);
            if (active.length !== 1 || active[0].mgnMode !== "cross" || Number(active[0].pos) !== Math.abs(params.size)) {
              throw new Error("尾量全平数量与交易所同侧完整仓位不一致");
            }
          } catch (error) {
            throw new OrderNotSubmittedError(error);
          }
          const closePositionRequest = {
            instId,
            mgnMode: "cross",
            posSide,
            clOrdId,
            autoCxl: false,
          };
          logger.warn(`OKX reduceOnly 数量低于 lotSize，改用全平接口:`, {
            contract: params.contract,
            instId,
            rawSize: params.size,
            lotSize,
            posSide,
            clOrdId,
          });
          const data = await this.submitPositionOrder("/api/v5/trade/close-position", closePositionRequest, params.beforeSend);
          if (!Array.isArray(data) || data.length !== 1 || data[0]?.instId !== instId ||
              data[0]?.posSide !== posSide || data[0]?.clOrdId !== clOrdId) {
            throw new Error("尾量全平回执不匹配，需按客户端标识核对");
          }
          // Close-position only acknowledges the request, without ordId or fills.
          // A delayed lookup stays uncertain in the journal; never replay the POST.
          const closedOrder = await this.getOrderByClientId(clOrdId, params.contract);
          if (closedOrder.positionSide !== posSide || Number(closedOrder.size) !== params.size) {
            throw new Error("尾量全平订单方向或数量不匹配，需核对");
          }
          return closedOrder;
        }
        throw new Error(`Invalid OKX order size after lot normalization: raw=${params.size}, lotSize=${lotSize}`);
      }
      const normalizedSize = params.size > 0 ? normalizedAbsSize : -normalizedAbsSize;
      // 确定订单方向和持仓方向
      const side = normalizedSize > 0 ? "buy" : "sell";
      const posSide = params.reduceOnly 
        ? (normalizedSize > 0 ? "short" : "long") // 平仓时方向相反
        : (normalizedSize > 0 ? "long" : "short"); // 开仓时方向一致
      
      // OKX 将 IOC/FOK 表示为订单类型；只有带价格时才使用限价族订单。
      const tif = String(params.tif || "").trim().toLowerCase();
      let ordType = "market";
      let px = "";
      
      if (params.price && params.price > 0) {
        ordType = tif === "ioc" || tif === "fok" ? tif : "limit";
        try { px = formatOrderDecimal(alignContractPrice(params.price, contractInfo, side === "buy" ? "down" : "up")); }
        catch (error) { throw new OrderNotSubmittedError(error); }
      }
      
      // 构建订单参数
      const order: any = {
        instId,
        tdMode: "cross", // 全仓模式
        side,
        posSide,
        ordType,
        sz: formatOrderDecimal(normalizedAbsSize),
      };
      if (params.clientOrderId) order.clOrdId = params.clientOrderId;
      
      if (ordType !== "market") {
        order.px = px;
      }
      // OKX can tighten the buy ceiling or sell floor at its current price band.
      // Restrict this to protected opening IOCs on the demo account.
      if (this.isTestnet && !params.reduceOnly && ordType === "ioc") {
        order.pxAmendType = "1";
      }
      
      // 平仓标识
      if (params.reduceOnly) {
        order.reduceOnly = true;
      }
      
      logger.info(`OKX 下单请求:`, {
        contract: params.contract,
        instId,
        size: normalizedSize,
        rawSize: params.size,
        lotSize,
        price: params.price,
        tif: params.tif,
        reduceOnly: params.reduceOnly,
        orderParams: order,
      });
      
      const data = await this.submitPositionOrder("/api/v5/trade/order", order, params.beforeSend);
      
      if (!data || data.length === 0) {
        throw new Error("No order response");
      }
      
      const result = data[0];
      
      logger.info(`OKX 下单响应:`, {
        ordId: result.ordId,
        sCode: result.sCode,
        sMsg: result.sMsg,
      });
      
      if (result.sCode !== "0") {
        throw new Error(`Order failed: ${result.sMsg} (code: ${result.sCode})`);
      }
      
      // 转换为 Gate 格式
      return {
        id: result.ordId,
        contract: params.contract,
        size: normalizedSize,
        price: Number(px) || 0,
        status: "open",
      };
    } catch (error: any) {
      const errorMessage = error.message || "Unknown error";
      logger.error("OKX 下单失败:", errorMessage);
      if (error instanceof OrderNotSubmittedError || error instanceof ConfirmedOrderRejectedError) throw error;
      throw new Error(`下单失败: ${errorMessage}`);
    }
  }

  /**
   * 获取订单详情
   * @param orderId 订单ID
   * @param contract 合约名称（可选）。如果提供，将直接查询；否则将遍历未完成订单和历史订单查找
   */
  async getOrder(orderId: string, contract?: string): Promise<any> {
    try {
      let order: any = null;
      
      if (contract) {
        // 如果提供了合约名称，直接查询（OKX API 要求同时提供 instId 和 ordId）
        const instId = this.toOkxContract(contract);
        order = await this.readExactOrder(instId, "ordId", orderId);
      } else {
        // 如果没有提供合约名称，先从未完成订单中查找
        logger.debug(`未提供合约名称，从订单列表中查找订单 ${orderId}`);
        
        const openOrders = await this.getOpenOrders();
        order = openOrders.find((o: any) => o.id === orderId);
        
        // 如果未完成订单中找不到，再从历史订单中查找（最近100条）
        if (!order) {
          logger.debug(`未完成订单中未找到，查询历史订单`);
          const historyOrders = await this.getOrderHistory(undefined, 100);
          order = historyOrders.find((o: any) => o.id === orderId);
        }
        
        if (!order) {
          const trades = await this.getMyTrades(undefined, 100);
          const fills = trades.filter((t: any) => t.order_id === orderId);
          if (fills.length > 0) {
            const contract = fills[0].contract;
            const sizeSum = fills.reduce((s: number, f: any) => s + Math.abs(parseFloat(f.size || "0")), 0);
            const avgFill = fills.reduce((s: number, f: any) => s + Math.abs(parseFloat(f.size || "0")) * parseFloat(f.price || "0"), 0) / (sizeSum || 1);
            const signedSize = fills.reduce((s: number, f: any) => s + parseFloat(f.size || "0"), 0);
            return {
              id: orderId,
              contract,
              size: signedSize.toString(),
              left: "0",
              price: "0",
              fill_price: avgFill.toFixed(6),
              status: "finished",
              create_time: fills[0].time,
              finish_time: fills[fills.length - 1].time,
            };
          }
          throw new Error("Order not found in open orders or recent history");
        }
        return order;
      }
      
      return this.normalizeOrder(order);
    } catch (error: any) {
      logger.error(`获取订单 ${orderId} 详情失败:`, error);
      throw error;
    }
  }

  private async readExactOrder(instId: string, field: "ordId" | "clOrdId", id: string) {
    const matches = (row: any) => row?.instId === instId && row[field] === id &&
      typeof row.ordId === "string" && row.ordId.length > 0;
    try {
      const rows = await this.request("GET", "/api/v5/trade/order", { instId, [field]: id });
      if (!Array.isArray(rows) || rows.length !== 1 || !matches(rows[0]))
        throw new Error(field === "ordId" ? "Order not found" : "客户端订单标识查询结果不匹配");
      return rows[0];
    } catch (error) {
      if (!(error instanceof OkxOrderDetailsBusyError)) throw error;
      const history = await this.request("GET", "/api/v5/trade/orders-history", { instType: "SWAP", instId, limit: "100" });
      const rows = Array.isArray(history) ? history.filter(matches) : [];
      const [order] = rows;
      if (rows.length !== 1 || !["filled", "canceled"].includes(order.state)) throw error;
      const normalized = this.normalizeOrder(order);
      if (Number(normalized.filled) > 0 && !(Number.isFinite(Number(order.avgPx)) && Number(order.avgPx) > 0))
        throw error;
      logger.info({ contract: instId, state: order.state }, "OKX 订单详情繁忙，已从订单历史核验同一订单终态");
      return order;
    }
  }

  private normalizeOrder(order: any): any {
      const totalSize = exchangeDecimal(order.sz, "OKX 订单数量");
      const filledSize = exchangeDecimal(order.accFillSz, "OKX 已成交数量");
      if (!["buy", "sell"].includes(order.side) || !Number.isFinite(totalSize) || totalSize <= 0 ||
          !Number.isFinite(filledSize) || filledSize < 0 || filledSize > totalSize ||
          (order.state === "filled" && filledSize !== totalSize)) {
        throw new Error("OKX 订单方向或成交数量无效");
      }
      // 转换原始 OKX 订单格式为统一格式
      const gateContract = this.toGateContract(order.instId);

      let status = "open";
      if (order.state === "filled") status = "finished";
      else if (order.state === "canceled") status = "cancelled";
      
      // 计算已成交数量
      const leftSize = totalSize - filledSize;
      
      // 转换为 Gate 格式（带符号的 size）
      let size = totalSize;
      if (order.side === "sell") {
        size = -size;
      }
      
      let left = leftSize;
      if (order.side === "sell") {
        left = -left;
      }
      
      return {
        id: order.ordId,
        clientOrderId: order.clOrdId,
        algoId: order.algoId,
        orderType: order.ordType,
        positionSide: order.posSide,
        contract: gateContract,
        size: size.toString(),
        left: left.toString(),
        filled: filledSize.toString(),
        price: order.px || "0",
        fill_price: order.avgPx || "0",
        status,
        create_time: parseInt(order.cTime) / 1000,
        finish_time: order.uTime ? parseInt(order.uTime) / 1000 : undefined,
      };
  }

  /**
   * 取消订单
   */
  async cancelOrder(orderId: string, contract?: string): Promise<any> {
    try {
      // 需要先获取订单信息以获取 instId
      const orderInfo = await this.getOrder(orderId, contract);
      const instId = this.toOkxContract(orderInfo.contract);
      
      const data = await this.request("POST", "/api/v5/trade/cancel-order", undefined, {
        instId,
        ordId: orderId,
      });
      
      if (!data || data.length === 0) {
        throw new Error("Cancel order failed");
      }
      
      const result = data[0];
      
      if (result.sCode !== "0") {
        throw new Error(`Cancel failed: ${result.sMsg}`);
      }
      
      return {
        id: result.ordId,
        status: "cancelled",
      };
    } catch (error: any) {
      logger.error(`取消订单 ${orderId} 失败:`, error);
      throw error;
    }
  }

  /**
   * 获取未成交订单
   */
  /** Recovery only needs to know whether any outstanding algo exists; one row is sufficient. */
  async getOpenConditionalOrders(contract?: string): Promise<any[]> {
    const pending: any[] = [];
    // https://www.okx.com/docs-v5/en/#order-book-trading-algo-trading-get-algo-order-list
    for (const ordType of ["conditional", "oco", "trigger", "move_order_stop", "chase", "twap", "iceberg", "smart_iceberg"]) {
      const rows = await this.request("GET", "/api/v5/trade/orders-algo-pending", {
        instType: "SWAP", ordType, limit: "1",
        ...(contract ? { instId: this.toOkxContract(contract) } : {}),
      });
      if (!Array.isArray(rows)) throw new Error("OKX 条件单核验返回格式异常");
      pending.push(...rows);
    }
    return pending;
  }

  async getPendingOrderRisk() {
    return okxPendingOrderRisk((path,params) => this.request("GET",path,params));
  }

  async getProtectiveStopByClientId(contract: string, clientOrderId: string) {
    const rows = await this.request("GET", "/api/v5/trade/order-algo", { algoClOrdId: clientOrderId });
    if (!Array.isArray(rows) || rows.length !== 1 || rows[0].algoClOrdId !== clientOrderId)
      throw new Error("OKX 保护单客户端标识不一致或结果不唯一");
    return okxProtectiveStop(rows, contract, exchangeIdentifier(rows[0].algoId));
  }

  async getOpenOrders(contract?: string): Promise<any[]> {
    try {
      const params: any = {
        instType: "SWAP",
      };
      
      if (contract) {
        params.instId = this.toOkxContract(contract);
      }
      
      const data = await this.request("GET", "/api/v5/trade/orders-pending", params);
      if (!Array.isArray(data)) throw new Error("OKX 挂单核验返回格式异常");
      
      return (data || []).map((order: any) => {
        const gateContract = this.toGateContract(order.instId);
        
        let size = parseFloat(order.sz || "0");
        if (order.side === "sell") {
          size = -size;
        }
        
        let left = parseFloat(order.sz || "0") - parseFloat(order.accFillSz || "0");
        if (order.side === "sell") {
          left = -left;
        }
        
        return {
          id: order.ordId,
          contract: gateContract,
          size: size.toString(),
          left: left.toString(),
          price: order.px || "0",
          status: "open",
          is_reduce_only: order.reduceOnly === "true" || order.reduceOnly === true,
          order_type: order.ordType,
          create_time: parseInt(order.cTime) / 1000,
        };
      });
    } catch (error: any) {
      logger.error("获取未成交订单失败:", error);
      throw error;
    }
  }

  /**
   * 设置仓位杠杆
   */
  async setLeverage(contract: string, leverage: number): Promise<any> {
    try {
      const instId = this.toOkxContract(contract);
      
      logger.info(`设置 ${contract} 杠杆为 ${leverage}x`);
      
      const data = await this.request("POST", "/api/v5/account/set-leverage", undefined, {
        instId,
        lever: leverage.toString(),
        mgnMode: "cross", // 全仓模式
      });
      
      if (!data || data.length === 0) {
        throw new Error("Set leverage failed: empty response");
      }
      
      const result = data[0];
      
      if (result.sCode !== undefined && result.sCode !== "0") {
        // 中文注释：记录详细错误码与信息，便于复盘与告警
        throw new Error(`Set leverage failed: ${result.sMsg} (sCode: ${result.sCode})`);
      }
      
      return {
        leverage: result.lever,
      };
    } catch (error: any) {
      // 中文注释：不抛出异常，允许继续下单；记录失败原因
      logger.warn(`设置 ${contract} 杠杆失败（可能已有持仓或参数受限）: ${error?.message || error}`);
      return null;
    }
  }

  /**
   * 获取资金费率
   */
  async getFundingRate(contract: string): Promise<any> {
    try {
      const instId = this.toOkxContract(contract);
      
      const data = await this.request("GET", "/api/v5/public/funding-rate", {
        instId,
      });
      
      if (!data || data.length === 0) {
        throw new Error("No funding rate data");
      }
      
      const fundingRate = data[0];
      if (!Number.isFinite(observedFundingRate(fundingRate?.fundingRate))) throw new Error("Missing funding rate");
      
      return {
        r: fundingRate.fundingRate,
        t: parseInt(fundingRate.fundingTime) / 1000,
      };
    } catch (error: any) {
      logger.error(`获取 ${contract} 资金费率失败:`, error);
      throw error;
    }
  }

  /**
   * 获取合约信息（包含持仓量等）
   */
  async getFundingRateHistory(contract: string, range?: { startTime?: number; endTime?: number; limit?: number }) {
    return loadSettledFundingRates("okx", this.toOkxContract(contract), range,
      params => this.request("GET", "/api/v5/public/funding-rate-history", params));
  }

  async getContractInfo(contract: string): Promise<any> {
    try {
      const instId = this.toOkxContract(contract);
      
      const data = await this.request("GET", "/api/v5/public/instruments", {
        instType: "SWAP",
        instId,
      });
      
      if (!data || data.length === 0) {
        throw new Error("Contract not found");
      }
      
      const info = data[0];
      
      // 转换为 Gate 格式
      return {
        name: contract,
        contractType: info.ctType, multiplierCurrency: info.ctValCcy, settlementCurrency: info.settleCcy,
        maxLeverage: Number(info.lever),
        orderSizeMin: contractNumber(info.minSz),
        orderSizeMax: contractNumber(info.maxLmtSz),
        marketOrderSizeMax: contractNumber(info.maxMktSz),
        quantoMultiplier: contractNumber(info.ctVal), // 合约乘数（使用驼峰命名与 Gate 保持一致）
        lotSize: contractNumber(info.lotSz), // 下单数量精度
        priceTick: parseFloat(info.tickSz || "0"), // 价格最小变动单位
      };
    } catch (error: any) {
      logger.error(`获取 ${contract} 合约信息失败:`, error);
      throw error;
    }
  }

  /**
   * 获取白名单排行所需的全市场行情
   */
  async getWhitelistRankingTickers() {
    return this.request("GET", "/api/v5/market/tickers", { instType: "SWAP" });
  }

  async getAllContracts(): Promise<any[]> {
    try {
      const data = await this.request("GET", "/api/v5/public/instruments", {
        instType: "SWAP",
      });
      const instruments = (data || []).filter((inst: any) => isUsdtSwapInstId(inst?.instId));
      const source = instruments.length > 0
        ? instruments
        : await this.request("GET", "/api/v5/market/tickers", { instType: "SWAP" });
      this.contractListCache = {
        ts: Date.now(),
        contracts: new Set(
          (source || [])
            .map((inst: any) => String(inst?.instId || "").toUpperCase())
            .filter((instId: string) => isUsdtSwapInstId(instId)),
        ),
      };
      if (instruments.length === 0 && Array.isArray(source) && source.length > 0) {
        logger.warn(`OKX public/instruments 未返回 USDT 永续，已使用 market/tickers 兜底生成 universe: count=${source.length}`);
      }
      
      return (source || [])
        .filter((inst: any) => isUsdtSwapInstId(inst.instId) && String(inst.state || "live").toLowerCase() === "live")
        .map((inst: any) => {
          const gateContract = this.toGateContract(inst.instId);
          return {
            name: gateContract,
              instId: inst.instId,
            status: inst.state,
            listedAt: inst.listTime,
            instType: inst.instType,
            orderSizeMin: parseFloat(inst.minSz || "1"),
            orderSizeMax: parseFloat(inst.maxLmtSz || "1000000"),
            lotSize: parseFloat(inst.lotSz || "1"),
            quantoMultiplier: parseFloat(inst.ctVal || "0.01"),
            priceTick: parseFloat(inst.tickSz || "0"),
          };
        });
    } catch (error: any) {
      logger.error("获取合约列表失败:", error);
      throw error;
    }
  }

  /**
   * 获取订单簿
   */
  async getOrderBook(contract: string, limit: number = 10): Promise<any> {
    try {
      const instId = this.toOkxContract(contract);
      await this.assertContractExists(contract, instId);
      
      const data = await this.request("GET", "/api/v5/market/books", {
        instId,
        sz: Math.min(limit, 400).toString(),
      });
      
      if (!data || data.length === 0) {
        throw new Error("No order book data");
      }
      
      const book = data[0];
      
      // OKX 格式: [price, size, deprecated, orders]
      // 转换为 Gate 格式: {p: price, s: size}
      return {
        exchangeTimestamp: Number(book.ts) || null,
        bids: (book.bids || []).map((bid: string[]) => ({
          p: bid[0],
          s: bid[1],
        })),
        asks: (book.asks || []).map((ask: string[]) => ({
          p: ask[0],
          s: ask[1],
        })),
      };
    } catch (error: any) {
      logger.error(`获取 ${contract} 订单簿失败:`, error);
      throw error;
    }
  }

  /**
   * 获取历史成交记录（我的成交）
   */
  async getMyTrades(contract?: string, limit: number = 10): Promise<any[]> {
    try {
      const params: any = {
        instType: "SWAP",
        limit: Math.min(limit, 100).toString(),
      };
      
      if (contract) {
        params.instId = this.toOkxContract(contract);
      }
      
      const data = await this.request("GET", "/api/v5/trade/fills", params);
      
      return (data || []).map((trade: any) => {
        const gateContract = this.toGateContract(trade.instId);
        return {
          contract: gateContract,
          id: trade.tradeId,
          order_id: trade.ordId,
          size: trade.side === "sell" ? `-${trade.fillSz}` : trade.fillSz,
          price: trade.fillPx,
          fee: trade.fee,
          time: parseInt(trade.ts) / 1000,
        };
      });
    } catch (error: any) {
      logger.error("获取我的历史成交记录失败:", error);
      throw error;
    }
  }

  async getOrderByClientId(clientOrderId: string, contract: string): Promise<any> {
    return this.normalizeOrder(await this.readExactOrder(this.toOkxContract(contract), "clOrdId", clientOrderId));
  }

  async getExecutionFills(contract: string, range: ExecutionFillRange) {
    const tradeIds = new Map<string, string>();
    const fills = await okxExecutionFills(contract, this.toOkxContract(contract), range,
      async params => {
        const rows = await this.request("GET", "/api/v5/trade/fills-history", params);
        if (Array.isArray(rows)) for (const row of rows) {
          if (typeof row.billId === "string" && typeof row.tradeId === "string") {
            if (tradeIds.has(row.billId) && tradeIds.get(row.billId) !== row.tradeId)
              throw new Error("OKX 同一成交账单返回冲突成交编号");
            tradeIds.set(row.billId, row.tradeId);
          }
        }
        return rows;
      });
    if (!this.isTestnet || process.env.EXCHANGE !== "okx" || process.env.OKX_USE_TESTNET !== "true" ||
        !this.apiKey || this.apiKey !== process.env.OKX_API_KEY) return fills;
    const { quantDb } = await import("../quant/storage");
    const { quantEnvironment, assertQuantEnvironment } = await import("../quant/environment");
    const { supplementOkxOrderFills } = await import("./okxSingleFillEvidence");
    const environment = quantEnvironment().id;
    const result = await supplementOkxOrderFills(quantDb, environment, contract, range, fills, async orderId => {
      const order = await this.readExactOrder(this.toOkxContract(contract), "ordId", orderId);
      assertQuantEnvironment("testnet", environment);
      return order;
    }, tradeIds);
    assertQuantEnvironment("testnet", environment);
    return result;
  }

  async getFundingPayments(range: ExecutionFillRange) {
    return okxFundingPayments(range, params => this.request("GET", "/api/v5/account/bills-archive", params));
  }

  /** Full-range exchange observations; not yet assigned to a local strategy/position. */
  async getPositionStatements(contract: string | undefined, range: ExecutionFillRange) {
    return readOkxPositionHistory(contract, range,
      params => this.request("GET", "/api/v5/account/positions-history", params));
  }

  /**
   * 获取历史仓位记录（包含部分平仓，不能直接作为逐笔交易相加）
   */
  async getPositionHistory(contract?: string, limit: number = 100, offset: number = 0): Promise<any[]> {
    try {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 ||
          !Number.isSafeInteger(offset) || offset < 0 || offset > 25000)
        throw new Error("历史仓位 limit/offset 超出查询范围");
      const endTime = Date.now();
      const data = await readOkxPositionHistory(contract, { startTime: endTime - 79 * 86400000, endTime },
        params => this.request("GET", "/api/v5/account/positions-history", params), offset + limit);
      return data.slice(offset, offset + limit).map(pos => ({
        ...pos,
        size: String(pos.direction === "short" ? -pos.closedQuantity : pos.closedQuantity),
        price: String(pos.closeAveragePrice), pnl: String(pos.grossPnl), fee: String(pos.tradingFee),
        close_time: pos.updatedAt / 1000,
      }));
    } catch (error: any) {
      logger.error("获取历史仓位记录失败:", error);
      throw error;
    }
  }

  /**
   * 获取历史结算记录（更详细的历史仓位信息）
   */
  async getSettlementHistory(contract?: string, limit: number = 100, offset: number = 0): Promise<any[]> {
    // OKX 没有单独的结算历史API，使用仓位历史代替
    return this.getPositionHistory(contract, limit, offset);
  }

  /**
   * 获取已完成的订单历史
   */
  async getOrderHistory(contract?: string, limit: number = 10): Promise<any[]> {
    try {
      const params: any = {
        instType: "SWAP",
        limit: Math.min(limit, 100).toString(),
        state: "filled",
      };
      
      if (contract) {
        params.instId = this.toOkxContract(contract);
      }
      
      const data = await this.request("GET", "/api/v5/trade/orders-history", params);
      
      return (data || []).map((order: any) => {
        const gateContract = this.toGateContract(order.instId);
        
        let size = parseFloat(order.sz || "0");
        if (order.side === "sell") {
          size = -size;
        }
        
        return {
          id: order.ordId,
          contract: gateContract,
          size: size.toString(),
          price: order.px || "0",
          fill_price: order.avgPx || "0",
          status: "finished",
          create_time: parseInt(order.cTime) / 1000,
          finish_time: parseInt(order.uTime) / 1000,
        };
      });
    } catch (error: any) {
      logger.error("获取订单历史失败:", error);
      throw error;
    }
  }

  async getFeeRates(contract: string): Promise<{ maker: number; taker: number }> {
    // OKX: 负费率为收费，正费率为返佣；内部约定正值为成本、负值为返佣。
    const costRate = (primary: unknown, alternative: unknown): number => {
      const raw = primary === undefined || primary === null || primary === "" ? alternative : primary;
      if (raw === undefined || raw === null || String(raw).trim() === "") throw new Error("OKX fee rate missing");
      if (typeof raw !== "string" && typeof raw !== "number") throw new Error("OKX fee rate invalid");
      const rate = Number(raw);
      if (!Number.isFinite(rate)) throw new Error("OKX fee rate invalid");
      return rate === 0 ? 0 : -rate;
    };
    const instId = this.toOkxContract(contract);
    const now = Date.now();
    const cached = this.feeCache.get(instId);
    const TTL = 60_000;
    if (cached && now - cached.ts < TTL) {
      return { maker: cached.maker, taker: cached.taker };
    }
    try {
      // 中文注释：首选仅传 instType，避免同时传 instId 与 instType 导致 50016
      const data = await this.request("GET", "/api/v5/account/trade-fee", { instType: "SWAP" });
      const fee = Array.isArray(data) ? data[0] : data;
      const maker = costRate(fee?.maker, fee?.makerU);
      const taker = costRate(fee?.taker, fee?.takerU);
      logger.info("[FeeRate] 查询模式=instType，仅SWAP", { instType: "SWAP", maker, taker });
      this.feeCache.set(instId, { maker, taker, ts: now });
      return { maker, taker };
    } catch {
      try {
        // 中文注释：回退为仅传 instId，以获取合约级费率
        const data2 = await this.request("GET", "/api/v5/account/trade-fee", { instId });
        const fee2 = Array.isArray(data2) ? data2[0] : data2;
        const maker2 = costRate(fee2?.maker, fee2?.makerU);
        const taker2 = costRate(fee2?.taker, fee2?.takerU);
        logger.warn("[FeeRate] 首选模式失败，切换为instId查询", { instId, maker: maker2, taker: taker2 });
        this.feeCache.set(instId, { maker: maker2, taker: taker2, ts: now });
        return { maker: maker2, taker: taker2 };
      } catch {
        const fallback = { maker: 0.0002, taker: 0.0005 };
        logger.warn("[FeeRate] 查询失败，使用回退默认费率", { fallback });
        this.feeCache.set(instId, { ...fallback, ts: now });
        return fallback;
      }
    }
  }

  /**
   * 获取未平仓合约（Open Interest）
   */
  async getOpenInterest(contract: string): Promise<{ openInterest: number; timestamp?: number }> {
    try {
      const instId = this.toOkxContract(contract);
      const data = await this.request("GET", "/api/v5/public/open-interest", { instId });
      const row = Array.isArray(data) ? data[0] : data;
      const oi = parseFloat(row?.oi || row?.openInterest || "0");
      const ts = parseInt(row?.ts || String(Date.now()), 10);
      return { openInterest: Number.isFinite(oi) ? oi : 0, timestamp: ts };
    } catch (error: any) {
      logger.warn(`获取 ${contract} OI 失败: ${error?.message || error}`);
      return { openInterest: 0, timestamp: Date.now() };
    }
  }

  /**
   * 获取 Rubik 多空比（按账户）
   * @param ccy 币种，例如 "BTC"
   * @param period 时间粒度，默认 5m，支持 [5m/1H/1D]
   * @param begin 开始时间（毫秒时间戳，可选）
   * @param end 结束时间（毫秒时间戳，可选）
   * @param limit 返回条数上限（可选）
   */
  async getLongShortAccountRatio(ccy: string, period: string = "5m", begin?: number, end?: number, limit?: number): Promise<any[]> {
    try {
      const params: Record<string, any> = { ccy, period };
      if (begin) params.begin = begin;
      if (end) params.end = end;
      if (limit) params.limit = limit;
      const data = await this.request("GET", "/api/v5/rubik/stat/contracts/long-short-account-ratio", params);
      // 规范化输出：[{ ts, longRatio, shortRatio, ratio }]
      const normalized = (data || []).map((row: any) => {
        const ts = parseInt(row.ts || row.timestamp || String(Date.now()), 10);
        const longR = Number.parseFloat(row.longRatio || row.long || row.buyRatio || "0");
        const shortR = Number.parseFloat(row.shortRatio || row.short || row.sellRatio || "0");
        const ratio = Number.isFinite(longR) && Number.isFinite(shortR) && (longR + shortR) > 0
          ? longR / (longR + shortR)
          : Number.parseFloat(row.ratio || "0");
        return { ts, longRatio: longR || 0, shortRatio: shortR || 0, ratio: Number.isFinite(ratio) ? ratio : 0 };
      });
      // 中文注释：为降低token与日志负担，仅返回最近 N 条样本（默认24，可通过环境变量 RUBIK_RATIO_LIMIT 配置；工具limit优先生效）
      const maxPoints = Number.isFinite(limit as number) ? (limit as number) : Number.parseInt(process.env.RUBIK_RATIO_LIMIT || "24");
      const safeN = Number.isFinite(maxPoints) && maxPoints > 0 ? maxPoints : 24;
      return normalized.slice(-safeN);
    } catch (error: any) {
      logger.warn(`获取 Rubik 账户多空比失败: ${ccy} ${period} - ${error?.message || error}`);
      return [];
    }
  }

  /**
   * 获取 Rubik 多空比（按持仓/大户）
   * @param ccy 币种，例如 "BTC"
   * @param period 时间粒度，默认 5m，支持 [5m/1H/1D]
   * @param begin 开始时间（毫秒时间戳，可选）
   * @param end 结束时间（毫秒时间戳，可选）
   * @param limit 返回条数上限（可选）
   */
  async getLongShortPositionRatio(ccy: string, period: string = "5m", begin?: number, end?: number, limit?: number): Promise<any[]> {
    const params: Record<string, any> = { ccy, period };
    if (begin) params.begin = begin;
    if (end) params.end = end;
    if (limit) params.limit = limit;
    try {
      // 优先尝试“按持仓”端点
      const data = await this.request("GET", "/api/v5/rubik/stat/contracts/long-short-position-ratio", params);
      const normalized = (data || []).map((row: any) => {
        const ts = parseInt(row.ts || row.timestamp || String(Date.now()), 10);
        const longR = Number.parseFloat(row.longRatio || row.long || row.buyRatio || "0");
        const shortR = Number.parseFloat(row.shortRatio || row.short || row.sellRatio || "0");
        const ratio = Number.isFinite(longR) && Number.isFinite(shortR) && (longR + shortR) > 0
          ? longR / (longR + shortR)
          : Number.parseFloat(row.ratio || "0");
        return { ts, longRatio: longR || 0, shortRatio: shortR || 0, ratio: Number.isFinite(ratio) ? ratio : 0 };
      });
      const maxPoints = Number.isFinite(limit as number) ? (limit as number) : Number.parseInt(process.env.RUBIK_RATIO_LIMIT || "24");
      const safeN = Number.isFinite(maxPoints) && maxPoints > 0 ? maxPoints : 24;
      return normalized.slice(-safeN);
    } catch (error: any) {
      // 兜底：某些环境下“持仓多空比”端点不可用，尝试“账户多空比”端点作为替代数据
      const msg = String(error?.message || "");
      if (msg.includes("Not Found") || msg.includes("404")) {
        try {
          const data2 = await this.request("GET", "/api/v5/rubik/stat/contracts/long-short-account-ratio", params);
          const normalized2 = (data2 || []).map((row: any) => {
            const ts = parseInt(row.ts || row.timestamp || String(Date.now()), 10);
            const longR = Number.parseFloat(row.longRatio || row.long || row.buyRatio || "0");
            const shortR = Number.parseFloat(row.shortRatio || row.short || row.sellRatio || "0");
            const ratio = Number.isFinite(longR) && Number.isFinite(shortR) && (longR + shortR) > 0
              ? longR / (longR + shortR)
              : Number.parseFloat(row.ratio || "0");
            return { ts, longRatio: longR || 0, shortRatio: shortR || 0, ratio: Number.isFinite(ratio) ? ratio : 0 };
          });
          const maxPoints = Number.isFinite(limit as number) ? (limit as number) : Number.parseInt(process.env.RUBIK_RATIO_LIMIT || "24");
          const safeN = Number.isFinite(maxPoints) && maxPoints > 0 ? maxPoints : 24;
          return normalized2.slice(-safeN);
        } catch (e2: any) {
          logger.warn(`获取 Rubik 持仓多空比失败且账户多空比回退失败: ${ccy} ${period} - ${e2?.message || e2}`);
          return [];
        }
      }
      logger.warn(`获取 Rubik 持仓多空比失败: ${ccy} ${period} - ${error?.message || error}`);
      return [];
    }
  }

  /**
   * 获取 Rubik 主动买卖量 (Taker Volume)
   * @param ccy 币种，例如 "BTC"
   * @param instType 产品类型，默认 SWAP，可选 [SPOT/FUTURES/SWAP/ANY]
   * @param period 时间粒度，默认 5m，支持 [5m/1H/1D]
   * @param begin 开始时间（毫秒时间戳，可选）
   * @param end 结束时间（毫秒时间戳，可选）
   */
  async getTakerVolume(ccy: string, instType: string = "CONTRACTS", period: string = "5m", begin?: number, end?: number): Promise<any[]> {
    try {
      const params: Record<string, any> = { ccy, instType, period };
      if (begin) params.begin = begin;
      if (end) params.end = end;
      const data = await this.request("GET", "/api/v5/rubik/stat/taker-volume", params);
      // 规范化输出：[{ ts, buyVol, sellVol, buySellRatio }]
      const normalized = normalizeTakerVolume(data);
      // 中文注释：为降低token与日志负担，仅返回最近 N 条样本（默认24，可通过环境变量 RUBIK_TAKER_LIMIT 配置）
      const maxPoints = Number.parseInt(process.env.RUBIK_TAKER_LIMIT || "24");
      const safeN = Number.isFinite(maxPoints) && maxPoints > 0 ? maxPoints : 24;
      const sliced = normalized.slice(-safeN);
      return sliced;
    } catch (error: any) {
      logger.warn(`获取 Rubik 主动买卖量失败: ${ccy} ${instType} ${period} - ${error?.message || error}`);
      return [];
    }
  }
}

/**
 * 全局 OKX 客户端实例（单例模式）
 */
let okxClientInstance: OkxClient | null = null;

/**
 * 创建全局 OKX 客户端实例（单例模式）
 */
export function createOkxClient(): OkxClient {
  // 如果已存在实例，直接返回
  if (okxClientInstance) {
    return okxClientInstance;
  }

  const apiKey = process.env.OKX_API_KEY;
  const apiSecret = process.env.OKX_API_SECRET;
  const passphrase = process.env.OKX_API_PASSPHRASE;

  if (!apiKey || !apiSecret || !passphrase) {
    throw new Error("OKX_API_KEY、OKX_API_SECRET 和 OKX_API_PASSPHRASE 必须在环境变量中设置");
  }

  // 创建并缓存实例
  okxClientInstance = new OkxClient(apiKey, apiSecret, passphrase);
  return okxClientInstance;
}
