import { positionExposure, type ExchangePosition } from "./positionExposure";
import {quoteExpiresAt, timedRequest} from "../marketDiscovery/cost";
import { observedFundingRate } from "./fundingRateHistory";
import { installExecutionCostObserver } from "./executionCostEvidence";
import { parseMarkPrice } from "./markPriceObservation";
import { ProtectiveStopAlreadyExistsError, ProtectiveStopPositionMissingError, ProtectiveStopTriggerCrossedError } from "./protectiveStopConflict";
import { ExchangeReadUnavailableError, PositionSnapshotInvalidatedError } from "./exchangeReadFailure";
import { floorOrderQuantity, contractNumber, alignContractPrice, formatOrderDecimal } from "../utils/orderUtils";
import { OrderNotSubmittedError, TradingInstrumentUnavailableError, checkOrderBeforeSend } from "./orderSubmissionError";
import {confirmedOkxPriceRejection,ConfirmedOrderRejectedError} from './confirmedOrderRejection';
import { OrderLookupNotFoundError } from "./orderLookupNotFound";
import { exchangeDecimal, optionalExchangeDecimal } from "../utils/exchangeDecimal";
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
import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "crypto";
import type { FuturesAccountInfo } from "./exchangeClient";
import { getExchangeCapabilities } from "./exchangeCapabilities";
import { recordExecutionClock } from "./executionClockEvidence";
import { recordOkxRead } from "./readProvenance";
import { okxExecutionFills, type ExecutionFillRange } from "./executionFills";
import { okxFundingPayments } from "./fundingPayments";
import { readOkxPositionHistory } from "./okxPositionHistory";
import { boundedPendingRead, okxPendingOrderRisk, OKX_PENDING_ALGO_TYPES } from "./pendingOrderRisk";
import { okxProtectiveStop } from "./protectiveStopDetails";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { createLogger } from "../utils/loggerUtils";
import { normalizeTakerVolume } from "../utils/rubikTakerVolume";
import { incMetric } from "../utils/metrics";
import { RISK_PARAMS } from "../config/riskParams";
import { getOkxWebSocketClient } from "./okxWebSocket";
import { exchangeRateLimiter, noteExchangeRateLimit, type ExchangeEndpointGroup } from "./exchangeRateLimiter";
import { getOkxPrivateRestBaseUrl, getOkxRestBaseUrl, getOkxRestFallbackBaseUrls } from "./okxEndpointConfig";
import { okxFetch } from "./okxHttpFetch";

const logger = createLogger({
  name: "okx-client",
  level: "info",
});

function classifyOkxEndpoint(endpoint: string, method: string): ExchangeEndpointGroup {
  const upperMethod = method.toUpperCase();
  if (endpoint.includes("/market/ticker") || endpoint.includes("/public/mark-price") || endpoint.includes("/market/index-tickers")) return "ticker";
  if (endpoint.includes("/public/instruments") || endpoint.includes("/public/position-tiers")) return "exchangeInfo";
  if (endpoint.includes("/market/candles") || endpoint.includes("/market/history-candles")) return "candles";
  if (endpoint.includes("/market/books")) return "orderbook";
  if (endpoint.includes("/public/funding-rate")) return "funding";
  if (endpoint.includes("/public/open-interest")) return "openInterest";
  if (endpoint.includes("/account/") || endpoint.includes("/positions")) return "account";
  if (upperMethod === "GET" && endpoint.includes("/trade/")) return "pendingOrders";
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

const OKX_POSITION_SIDES = new Set(["long", "short", "net"]);
const OKX_SWAP_INST_ID_PATTERN = /^([\p{L}\p{N}]+)-([A-Z0-9]+)-SWAP$/u;
const OKX_KNOWN_NON_USDT_SWAP_QUOTES = new Set(["USD", "USDC"]);

function isValidOkxClientOrderId(id: string): boolean {
  return /^[a-zA-Z0-9]{1,32}$/.test(id);
}

function normalizeOkxBar(interval: string): string {
  const raw = String(interval || "5m").trim();
  const map: Record<string, string> = {
    "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m",
    "1h": "1H", "1H": "1H", "2h": "2H", "2H": "2H", "4h": "4H", "4H": "4H",
    "6h": "6H", "6H": "6H", "12h": "12H", "12H": "12H",
    "1d": "1D", "1D": "1D", "1w": "1W", "1W": "1W", "1M": "1M",
  };
  return map[raw] || raw;
}

function parseOkxRubikRatioRows(data: unknown): Array<{ ts: number; longRatio: number; shortRatio: number; ratio: number }> {
  if (!Array.isArray(data)) return [];
  const parsed: Array<{ ts: number; longRatio: number; shortRatio: number; ratio: number }> = [];
  for (const row of data) {
    if (Array.isArray(row) && row.length >= 2) {
      const ts = Number.parseInt(String(row[0]), 10);
      const lsRatio = Number.parseFloat(String(row[1]));
      if (!Number.isFinite(ts) || !Number.isFinite(lsRatio) || lsRatio < 0) continue;
      // OKX Rubik returns [ts, long/short ratio]; derive normalized longRatio & shortRatio summing to 1.
      const longShare = lsRatio / (1 + lsRatio);
      const shortShare = 1 / (1 + lsRatio);
      parsed.push({ ts, longRatio: longShare, shortRatio: shortShare, ratio: lsRatio });
      continue;
    }
    if (row && typeof row === "object") {
      const rec = row as Record<string, any>;
      const ts = Number.parseInt(String(rec.ts || rec.timestamp || Date.now()), 10);
      const longR = Number.parseFloat(String(rec.longRatio || rec.long || rec.buyRatio || "0"));
      const shortR = Number.parseFloat(String(rec.shortRatio || rec.short || rec.sellRatio || "0"));
      const ratio = Number.isFinite(longR) && Number.isFinite(shortR) && (longR + shortR) > 0
        ? longR / (longR + shortR)
        : Number.parseFloat(String(rec.ratio || "0"));
      parsed.push({ ts, longRatio: Number.isFinite(longR) ? longR : 0, shortRatio: Number.isFinite(shortR) ? shortR : 0, ratio: Number.isFinite(ratio) ? ratio : 0 });
    }
  }
  return parsed.sort((a, b) => a.ts - b.ts);
}

const OKX_TRANSIENT_ERROR_CODES = new Set(["50001", "50004", "50013", "50014", "50026"]);
const OKX_PREPARATION_MAX_AGE_MS = 2000;
const OKX_CONTRACT_INFO_TTL_MS = 60_000;
const OKX_CONTRACT_INFO_STALE_TTL_MS = 600_000;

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

type OkxPositionSnapshot = { seq: number; generation: number; ok: true; data: any[]; ts: number };

export class OkxClient {
  readonly capabilities = getExchangeCapabilities("okx");
  private modeSetupTail: Promise<unknown> = Promise.resolve();
  private preparationGeneration = 0;
  private readonly preparedSubmission = new AsyncLocalStorage<{
    key: string;
    contract: string;
    metadata: any;
    configuration: { hedgeMode: boolean; marginType: "CROSSED" | "ISOLATED"; leverage: number; maxNotionalValue: number };
    requestedAt: number;
    generation: number;
    consumed: boolean;
  }>();
  private timeOffset: number | null = null;
  private timeOffsetUpdatedAt = 0;
  // A rejected specification must not fall back to an older multiplier or an inline estimate.
  private readonly rejectedContracts = new Set<string>();
  private readonly contractReads = new Map<string, number>();
  private contractInfoCache: Map<string, { data: any; ts: number }> = new Map();

  async placeProtectiveStop(contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string): Promise<string> {
    if (clientOrderId !== undefined && !isValidOkxClientOrderId(clientOrderId)) {
      throw new OrderNotSubmittedError(`OKX 保护单客户端标识不合规: ${clientOrderId}`);
    }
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
        const hasStopTrigger = row.slTriggerPx !== undefined && row.slTriggerPx !== "" && Number(row.slTriggerPx) > 0;
        if (row.posSide === side && row.closeFraction === "1" && hasStopTrigger) {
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

  /** Amend the existing protective stop in place without cancelling coverage on failure. */
  async amendProtectiveStop(contract: string, orderId: string, side: "long" | "short", price: number, requestId: string) {
    if (!isValidOkxClientOrderId(requestId)) {
      throw new Error(`OKX 原生止损改单请求标识不合规: ${requestId}`);
    }
    const current = await this.getProtectiveStop(contract, orderId);
    if (!current?.active || current.side !== side || !current.closeAll || !current.reduceOnly || !current.markPrice || !current.stopMarket ||
        !Number.isFinite(price) || price <= 0 || !current.triggerPrice)
      throw new Error("OKX 原单不满足保留保护并修改止损的条件");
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

  async getProtectiveStop(contract: string, orderId: string, kind: "conditional"|"trigger"="conditional") {
    const rows = await this.request("GET", "/api/v5/trade/order-algo", { algoId: orderId });
    const details = okxProtectiveStop(rows, contract, orderId);
    if (details) return details;
    // A missing detail receipt (including 51603) does not prove cancellation.
    // Query history by exact algoId; never infer a terminal state from an empty list.
    const scope = { ordType: kind, instId: this.toOkxContract(contract) };
    const history = await this.request("GET", "/api/v5/trade/orders-algo-history", { ...scope, algoId: orderId });
    const exact = okxProtectiveStop(history, contract, orderId);
    if (exact) return exact;
    // The exact index can temporarily lag after a trigger. Read one page per terminal state.
    for (const state of ["effective", "canceled", "order_failed"]) {
      const stateRows = await this.request("GET", "/api/v5/trade/orders-algo-history", { ...scope, state, limit: "100" });
      if (!Array.isArray(stateRows)) throw new Error("OKX 保护单历史列表格式异常");
      const matches = stateRows.filter(row => row?.algoId === orderId);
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

  /**
   * OKX 同方向只允许存在 1 张 closeFraction="1" 的 conditional 止盈止损单（否则报 51088）。
   * 为确保原生止盈与原生止损完全解耦（撤改止盈绝不干扰止损），OKX 原生止盈采用
   * ordType="trigger" + reduceOnly=true + mark 触发价 + 市价(orderPx="-1")。
   */
  async placeNativeTakeProfit(contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string): Promise<string> {
    if (clientOrderId !== undefined && !isValidOkxClientOrderId(clientOrderId)) {
      throw new OrderNotSubmittedError(`OKX 止盈单客户端标识不合规: ${clientOrderId}`);
    }
    const positions = await this.getPositions(1, { forceRefresh: true });
    const matchedPos = positions.find(
      (p: any) =>
        p.contract === contract &&
        ((side === "long" && Number(p.size) > 0) || (side === "short" && Number(p.size) < 0)),
    );
    const posSize = matchedPos ? Math.abs(Number(matchedPos.size)) : 0;
    if (!Number.isFinite(posSize) || posSize <= 0) {
      throw new ProtectiveStopPositionMissingError("OKX 止盈挂单时同向持仓不存在");
    }
    const rows = await this.request("POST", "/api/v5/trade/order-algo", undefined, {
      instId: this.toOkxContract(contract),
      tdMode: "cross",
      side: side === "long" ? "sell" : "buy",
      posSide: side,
      ordType: "trigger",
      sz: formatOrderDecimal(posSize),
      triggerPx: formatOrderDecimal(triggerPrice),
      triggerPxType: "mark",
      orderPx: "-1",
      reduceOnly: true,
      ...(clientOrderId ? { algoClOrdId: clientOrderId } : {}),
    });
    if (!rows[0]?.algoId || (rows[0].sCode && rows[0].sCode !== "0")) {
      throw new Error(`OKX 原生止盈单失败: ${rows[0]?.sMsg || "missing algoId"} (sCode: ${rows[0]?.sCode || ""})`);
    }
    return exchangeIdentifier(rows[0].algoId);
  }

  async findNativeTakeProfit(contract: string, side: "long" | "short"): Promise<{ id: string; contract: string; side: "long" | "short"; triggerPrice: number; active: boolean } | null> {
    const instId = this.toOkxContract(contract);
    const expectedSide = side === "long" ? "sell" : "buy";
    const matches: any[] = [];
    let after: string | undefined;
    for (let page = 0; page < 20; page++) {
      const rows = await this.request("GET", "/api/v5/trade/orders-algo-pending", {
        instType: "SWAP",
        instId,
        ordType: "trigger",
        limit: "100",
        ...(after ? { after } : {}),
      });
      if (!Array.isArray(rows)) throw new Error("OKX 原生止盈列表格式无效");
      for (const row of rows) {
        if (row.instId !== instId) throw new Error("OKX 原生止盈合约不符");
        const tpPrice = Number(row.triggerPx);
        const isReduce = row.reduceOnly === "true" || row.reduceOnly === true;
        if (
          row.posSide === side &&
          row.side === expectedSide &&
          isReduce &&
          row.triggerPxType === "mark"
        ) {
          if (!Number.isFinite(tpPrice) || tpPrice <= 0 || row.state !== "live")
            throw new Error("OKX 原生止盈触发价或状态异常");
          matches.push(row);
        }
      }
      if (rows.length < 100) break;
      const next = exchangeIdentifier(rows.at(-1)?.algoId);
      if (next === after || page === 19) throw new Error("OKX 原生止盈列表分页不完整");
      after = next;
    }
    if (!matches.length) return null;
    if (matches.length !== 1) throw new Error("OKX 同方向止盈单不唯一");
    const preferred = matches[0];
    return {
      id: exchangeIdentifier(preferred.algoId),
      contract,
      side,
      triggerPrice: Number(preferred.triggerPx),
      active: preferred.state === "live" || preferred.state === "pause",
    };
  }

  async cancelNativeTakeProfit(contract: string, orderId: string): Promise<void> {
    await this.cancelProtectiveStop(contract, orderId);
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
    
    let url = (isPublicEndpoint ? this.baseUrl : getOkxPrivateRestBaseUrl()) + requestPath;
    // 中文注释：备用域名列表（用于 ENOTFOUND/DNS 问题时回退）
    const fallbackHosts = getOkxRestFallbackBaseUrls();
    
    const methodUpper = method.toUpperCase();
    const endpointGroup = classifyOkxEndpoint(endpoint, methodUpper);
    // A write timeout is an unknown execution, not evidence that retrying is safe.
    const deadline = methodUpper === "GET" && ["/api/v5/trade/orders-algo-pending", "/api/v5/trade/orders-pending"].includes(endpoint)
      ? quoteExpiresAt() : undefined;
    const maxRetries = methodUpper === "GET" && deadline === undefined ? 3 : 0;
    let lastError: any;
    for (let i = 0; i <= maxRetries; i++) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!isPublicEndpoint) {
          await this.ensureTimeOffset();
        }
        await exchangeRateLimiter.acquire("okx", endpointGroup);
        await checkOrderBeforeSend(beforeSend);
        if (!isPublicEndpoint) {
          const timestamp = new Date(Date.now() + (this.timeOffset ?? 0)).toISOString();
          headers["OK-ACCESS-TIMESTAMP"] = timestamp;
          headers["OK-ACCESS-SIGN"] = this.sign(timestamp, method, requestPath, bodyStr);
        }
        const controller = new AbortController();
        const remaining = deadline === undefined ? 10000 : Math.min(10000, deadline - Date.now());
        if (remaining <= 0) throw Error("quote_budget_expired");
        timeout = setTimeout(() => controller.abort(), remaining);
        const readStartedAt = Date.now();
        const response = await timedRequest("okx",endpointGroup,()=>okxFetch(url, {
          method,
          headers,
          body: bodyStr || undefined,
          signal: controller.signal,
        }));
        if(response.status===429)noteExchangeRateLimit(endpointGroup,"HTTP 429","okx",response.headers);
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
        if (methodUpper === "GET" && endpoint === "/api/v5/trade/order" && responseCode === "50013")
          throw new OkxOrderDetailsBusyError();
        // 针对 429/50011 的限流处理：遵循 Retry-After 或指数退避后重试
        const isRateLimited = response.status === 429 || responseCode === "50011";
        if(response.status!==429&&isRateLimited)noteExchangeRateLimit(endpointGroup,"code 50011","okx",response.headers);
        if (deadline !== undefined && (isRateLimited || !response.ok || Date.now() >= deadline))
          throw new ExchangeReadUnavailableError("OKX 条件单核验超时或不可用");
        if (isRateLimited && i < maxRetries) {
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
          && endpoint === "/api/v5/trade/order" && params?.instId && (params?.clOrdId || params?.ordId))
          throw new OrderLookupNotFoundError("okx", this.toGateContract(params.instId), String(params.clOrdId || params.ordId));
        // 其他业务错误：抛出
        if (responseCode !== "0") {
          const rejected=confirmedOkxPriceRejection(response.status,methodUpper,endpoint,body,data);
          if(rejected)throw rejected;
          // OKX Post-Only 订单触发立即成交而被交易所拒单，明确未挂出也未成交
          if (response.status === 200 && responseCode === "1" && methodUpper === "POST" && endpoint === "/api/v5/trade/order" &&
              body?.ordType === "post_only" && Array.isArray(data.data) && data.data.length === 1 && !data.data[0]?.ordId &&
              ["51008", "51121", "51094"].includes(String(data.data[0]?.sCode || ""))) {
            throw new OrderNotSubmittedError(`OKX Post-Only 挂单立即吃单被拒 (sCode: ${data.data[0].sCode}): ${data.data[0].sMsg || ""}`);
          }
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
        const causeCode = String(error?.cause?.code || "");
        const isNetworkError =
          error?.name === "TypeError" ||
          error?.name === "TimeoutError" ||
          (typeof error?.message === "string" && error.message.includes("fetch failed")) ||
          error?.name === "AbortError" ||
          (typeof error?.message === "string" && error.message.includes("socket disconnected")) ||
          ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"].includes(causeCode);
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

  private async ensureTimeOffset(force = false): Promise<void> {
    const now = Date.now();
    if (!force && this.timeOffset !== null && now - this.timeOffsetUpdatedAt < 60_000) return;
    try {
      const requestedAt = Date.now();
      const privateBase = getOkxPrivateRestBaseUrl();
      const response = await okxFetch(`${privateBase}/api/v5/public/time`, {
        method: "GET",
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return;
      const payload = await response.json() as { code?: string; data?: Array<{ ts?: string }> };
      const receivedAt = Date.now();
      const serverTime = Number(payload?.data?.[0]?.ts);
      if (payload?.code === "0" && Number.isFinite(serverTime) && serverTime > 0) {
        this.timeOffset = serverTime - receivedAt;
        this.timeOffsetUpdatedAt = receivedAt;
        recordExecutionClock(this, {
          exchange: "okx",
          host: privateBase,
          testnet: this.isTestnet,
          requestedAt,
          receivedAt,
          serverTime,
        });
      }
    } catch {
      if (this.timeOffset === null) this.timeOffset = 0;
    }
  }

  async getLeverageBrackets(contract: string): Promise<Array<{ initialLeverage: number; notionalFloor: number; notionalCap: number }>> {
    const instId = this.toOkxContract(contract);
    const instFamily = instId.replace(/-SWAP$/i, "");
    const rows = await this.request("GET", "/api/v5/public/position-tiers", {
      instType: "SWAP",
      tdMode: "cross",
      instFamily,
      instId,
    });
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error(`OKX 仓位档位列表为空: ${contract}`);
    }
    const info = await this.getContractInfo(contract).catch(() => null);
    const ctVal = Number(info?.quantoMultiplier || 0);
    const ticker = ctVal > 0 ? await this.request("GET", "/api/v5/public/mark-price", { instType: "SWAP", instId }).catch(() => null) : null;
    const markPx = Number(Array.isArray(ticker) ? ticker[0]?.markPx : 0);
    const unitUsd = ctVal > 0 && markPx > 0 ? ctVal * markPx : 1;
    return rows.map((row: any) => {
      const maxLever = Math.floor(Number(row.maxLever));
      const minSz = Number(row.minSz || 0);
      const maxSz = Number(row.maxSz || 0);
      if (!Number.isInteger(maxLever) || maxLever < 1 || !Number.isFinite(minSz) || !Number.isFinite(maxSz) || maxSz <= minSz) {
        throw new Error(`OKX 仓位档位数据无效: ${contract}`);
      }
      return {
        initialLeverage: maxLever,
        notionalFloor: minSz * unitUsd,
        notionalCap: maxSz * unitUsd,
      };
    });
  }

  async getTradingConfiguration(contract: string): Promise<{ hedgeMode: boolean; marginType: "CROSSED" | "ISOLATED"; leverage: number; maxNotionalValue: number }> {
    const instId = this.toOkxContract(contract);
    const [configRows, leverRows] = await Promise.all([
      this.request("GET", "/api/v5/account/config"),
      this.request("GET", "/api/v5/account/leverage-info", { instId, mgnMode: "cross" }),
    ]);
    if (!Array.isArray(configRows) || configRows.length < 1 || typeof configRows[0]?.posMode !== "string") {
      throw new Error("OKX 账户配置响应无效");
    }
    if (!Array.isArray(leverRows) || leverRows.length < 1) {
      throw new Error(`OKX 杠杆配置响应无效: ${contract}`);
    }
    const matched = leverRows.find((r: any) => r?.instId === instId && r?.mgnMode === "cross") || leverRows[0];
    if (matched?.instId !== instId) {
      throw new Error(`OKX 杠杆配置合约不匹配: expected=${instId}, actual=${matched?.instId}`);
    }
    const leverage = Number(matched.lever);
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 150) {
      throw new Error(`OKX 当前杠杆无效: ${matched.lever}`);
    }
    let maxNotionalValue = Number.MAX_SAFE_INTEGER;
    try {
      const brackets = await this.getLeverageBrackets(contract);
      const eligible = brackets.filter((b) => b.initialLeverage >= leverage);
      if (eligible.length > 0) {
        maxNotionalValue = Math.max(...eligible.map((b) => b.notionalCap));
      }
    } catch {
      // Position tiers are best-effort for maxNotionalValue; leverage & hedge mode remain strict.
    }
    return {
      hedgeMode: configRows[0].posMode === "long_short_mode",
      marginType: matched.mgnMode === "isolated" ? "ISOLATED" : "CROSSED",
      leverage,
      maxNotionalValue,
    };
  }

  private preparationKey(params: { contract: string; size: number; price?: number; tif?: string; reduceOnly?: boolean; expectedLeverage?: number }): string {
    return JSON.stringify([
      params.contract,
      params.size,
      params.price ?? null,
      String(params.tif || "").trim().toLowerCase(),
      Boolean(params.reduceOnly),
      params.expectedLeverage ?? null,
    ]);
  }

  private assertPreparationFresh(prepared: { requestedAt: number; generation: number }): void {
    const age = Date.now() - prepared.requestedAt;
    if (prepared.generation !== this.preparationGeneration || age < 0 || age >= OKX_PREPARATION_MAX_AGE_MS) {
      throw new OrderNotSubmittedError(`OKX 下单准备快照已过期或配置已变更 (age=${age}ms)`);
    }
  }

  async withOrderPreparation<T>(
    params: { contract: string; size: number; price?: number; tif?: string; reduceOnly?: boolean; expectedLeverage?: number },
    submit: () => Promise<T>,
    _finalReads?: "quant" | "cadence",
  ): Promise<T> {
    if (this.preparedSubmission.getStore()) {
      throw new OrderNotSubmittedError("OKX 不允许嵌套调用 withOrderPreparation");
    }
    const tif = String(params.tif || "").trim().toLowerCase();
    if (params.reduceOnly || !["ioc", "gtx", "post_only", "poc"].includes(tif) || !(Number(params.price) > 0) || !Number.isInteger(params.expectedLeverage)) {
      throw new OrderNotSubmittedError("OKX withOrderPreparation 仅支持带限价和明确杠杆的新开仓 IOC/Post-Only 委托");
    }
    await Promise.all([
      exchangeRateLimiter.acquire("okx", "exchangeInfo"),
      exchangeRateLimiter.acquire("okx", "account"),
      exchangeRateLimiter.acquire("okx", "trading"),
    ]);
    const generation = this.preparationGeneration;
    const requestedAt = Date.now();
    let configuration: { hedgeMode: boolean; marginType: "CROSSED" | "ISOLATED"; leverage: number; maxNotionalValue: number };
    let metadata: any;
    try {
      const [cfg, info] = await Promise.all([
        this.getTradingConfiguration(params.contract),
        this.getContractInfo(params.contract, true),
        this.assertTradingInstrumentAvailable(params.contract),
      ]);
      configuration = cfg;
      metadata = info;
    } catch (error) {
      throw error instanceof OrderNotSubmittedError ? error : new OrderNotSubmittedError(error);
    }
    if (!configuration.hedgeMode || configuration.marginType !== "CROSSED" || configuration.leverage !== params.expectedLeverage) {
      throw new OrderNotSubmittedError(
        `OKX 账户交易配置与预期不符: hedgeMode=${configuration.hedgeMode}, marginType=${configuration.marginType}, leverage=${configuration.leverage}, expected=${params.expectedLeverage}`,
      );
    }
    const prepared = {
      key: this.preparationKey(params),
      contract: params.contract,
      metadata,
      configuration,
      requestedAt,
      generation,
      consumed: false,
    };
    this.assertPreparationFresh(prepared);
    return this.preparedSubmission.run(prepared, submit);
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
          const cachedMark = typeof (wsClient as any).getCachedMarkPrice === "function"
            ? (wsClient as any).getCachedMarkPrice(instId)
            : null;
          const open24h = parseFloat(ticker.open24h);
          const lastVal = parseFloat(ticker.last);
          const changePct = Number.isFinite(open24h) && open24h > 0 && Number.isFinite(lastVal)
            ? (((lastVal - open24h) / open24h) * 100).toFixed(2)
            : "0";
          return {
            contract,
            last: ticker.last,
            bid: ticker.bidPx != null ? String(ticker.bidPx) : undefined,
            ask: ticker.askPx != null ? String(ticker.askPx) : undefined,
            markPrice: cachedMark?.markPx || ticker.markPx || "0",
            indexPrice: ticker.idxPx || "0",
            high24h: ticker.high24h,
            low24h: ticker.low24h,
            volume24h: ticker.vol24h,
            quoteVolume24h: ticker.volCcy24h && Number.isFinite(lastVal) ? String(parseFloat(ticker.volCcy24h) * lastVal) : undefined,
            changePercentage: changePct,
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
    
    // 降级到 REST API（重试统一由 request 管理，避免嵌套重试放大）
    const [data, markRows] = await Promise.all([
      this.request("GET", "/api/v5/market/ticker", { instId }),
      this.request("GET", "/api/v5/public/mark-price", { instType: "SWAP", instId }).catch(() => null),
    ]);
    if (!data || data.length === 0) {
      throw new Error("No ticker data returned");
    }
    const ticker = data[0];
    const markPx = Array.isArray(markRows) && markRows[0]?.markPx ? String(markRows[0].markPx) : "0";
    const open24h = parseFloat(ticker.open24h);
    const lastVal = parseFloat(ticker.last);
    const changePct = Number.isFinite(open24h) && open24h > 0 && Number.isFinite(lastVal)
      ? (((lastVal - open24h) / open24h) * 100).toFixed(2)
      : "0";
    return {
      contract,
      last: ticker.last,
      bid: ticker.bidPx != null ? String(ticker.bidPx) : undefined,
      ask: ticker.askPx != null ? String(ticker.askPx) : undefined,
      markPrice: markPx,
      indexPrice: "0",
      high24h: ticker.high24h,
      low24h: ticker.low24h,
      volume24h: ticker.vol24h,
      quoteVolume24h: ticker.volCcy24h && Number.isFinite(lastVal) ? String(parseFloat(ticker.volCcy24h) * lastVal) : undefined,
      changePercentage: changePct,
    };
  }

  /**
   * 获取合约K线数据
   */
  async getFuturesCandles(
    contract: string,
    interval: string = "5m",
    limit: number = 100,
    _retries: number = 2,
    range?: { startTime?: number; endTime?: number }
  ): Promise<any[]> {
    const instId = this.toOkxContract(contract);
    await this.assertContractExists(contract, instId);
    
    // OKX 支持: 1m, 3m, 5m, 15m, 30m, 1H, 2H, 4H, 6H, 12H, 1D, 1W, 1M
    const bar = normalizeOkxBar(interval);

    if (range?.startTime || range?.endTime || limit > 300) {
      const desiredLimit = Math.max(1, Math.min(5000, Math.floor(Number(limit) || 100)));
      const startTime = Number.isFinite(range?.startTime) ? Math.floor(Number(range?.startTime)) : 0;
      let cursorEnd = Number.isFinite(range?.endTime) ? Math.floor(Number(range?.endTime)) : Date.now();
      const out: any[] = [];
      // OKX /market/history-candles 单页硬上限为 100 条
      const maxPages = Math.min(256, Math.ceil(desiredLimit / 100) + 4);
      for (let page = 0; page < maxPages && out.length < desiredLimit && cursorEnd > startTime; page++) {
        const data = await this.request("GET", "/api/v5/market/history-candles", {
          instId,
          bar,
          limit: Math.min(100, desiredLimit - out.length),
          after: String(cursorEnd),
        });
        if (!Array.isArray(data) || data.length === 0) break;
        const mapped = data.map((candle: string[]) => ({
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
        if (!Number.isFinite(oldestMs) || oldestMs >= cursorEnd) break;
        cursorEnd = oldestMs - 1;
        if (data.length < 100 && !range?.startTime) break;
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
        if (!wsCandles || wsCandles.length < limit) {
          await wsClient.subscribe(`candle${bar}`, instId);
          wsCandles = await wsClient.waitForCandles(instId, bar, 3000);
        }
        if (wsCandles && wsCandles.length >= limit) {
          const mapped = wsCandles
            .map((candle: string[]) => ({
              t: parseInt(candle[0]) / 1000,
              o: candle[1],
              h: candle[2],
              l: candle[3],
              c: candle[4],
              v: candle[5],
              sum: candle[7],
              confirm: candle[8],
            }))
            .sort((a: any, b: any) => a.t - b.t)
            .slice(-Math.min(limit, 300));
          // 校验除最后一根外全部严格递增且无重复
          let contiguous = mapped.length >= Math.min(limit, 300);
          for (let idx = 1; contiguous && idx < mapped.length; idx++) {
            if (!(mapped[idx].t > mapped[idx - 1].t)) contiguous = false;
          }
          if (contiguous) return mapped;
        }
      } catch (wsError) {
        logger.warn(`WebSocket 获取 ${contract} ${bar} K线失败，降级到 REST API:`, wsError as any);
      }
    }
    
    const data = await this.request("GET", "/api/v5/market/candles", {
      instId,
      bar,
      limit: Math.min(limit, 300), // OKX 最大 300
    });
    if (!Array.isArray(data)) throw new Error("OKX K线响应格式无效");
    return data.map((candle: string[]) => ({
      t: parseInt(candle[0]) / 1000,
      o: candle[1],
      h: candle[2],
      l: candle[3],
      c: candle[4],
      v: candle[5],
      sum: candle[7],
      confirm: candle[8],
    })).reverse();
  }

  /**
   * 获取账户余额（重试统一由 request 管理）
   */
  async getFuturesAccount(_retries: number = 2): Promise<FuturesAccountInfo> {
    // request() owns the bounded GET retry budget; do not multiply it here.
    const data = await this.request("GET", "/api/v5/account/balance");
    
    if (!Array.isArray(data) || data.length !== 1 || !data[0] || typeof data[0] !== "object" || Array.isArray(data[0])) {
      throw new Error("OKX 账户响应格式异常，必须恰有一条账户记录");
    }

    const account = data[0];
    if (!Array.isArray(account.details)) throw new Error("OKX 账户明细格式异常");
    // Account totals cover every currency. Opposite or identical duplicate rows are both ambiguous.
    const currencies = new Set<string>();
    for (const row of account.details) {
      const ccy = row?.ccy;
      if (Array.isArray(row) || typeof ccy !== "string" || !ccy || /\s/.test(ccy)) {
        throw new Error("OKX 账户明细格式异常");
      }
      const key = ccy.toUpperCase();
      if (currencies.has(key)) throw new Error(`OKX 账户明细存在重复 ${key} 记录，无法确认账户权益`);
      currencies.add(key);
    }
    const usdtDetail = account.details.find((row: any) => row.ccy === "USDT");
    if (!usdtDetail) throw new Error("OKX USDT account not found");
    const totalEqNum = optionalExchangeDecimal(account.totalEq, "OKX 账户总权益");
    const accountAvailEqNum = optionalExchangeDecimal(account.availEq, "OKX 账户可用权益");

    // 统一单位与保守权益上限校验：
    // - totalEq 与 eqUsd 单位为 USD；eq / cashBal / upl / availBal 单位为 USDT
    // - 严禁在缺关键字段、非正值、可用超权益或口径不一致时按虚高余额放行增仓
    const usdtEqNum = exchangeDecimal(usdtDetail.eq, "OKX USDT 权益");
    const usdtEqUsdNum = optionalExchangeDecimal(usdtDetail.eqUsd, "OKX USDT 美元权益");
    const explicitUsdtUplNum = optionalExchangeDecimal(usdtDetail.upl, "OKX USDT 未实现盈亏");
    const usdtUplNum = explicitUsdtUplNum ?? 0;
    const uplMissing = explicitUsdtUplNum === undefined;
    const cashBalNum = optionalExchangeDecimal(usdtDetail.cashBal, "OKX USDT 现金余额");
    const availBalNum = optionalExchangeDecimal(usdtDetail.availBal, "OKX USDT 可用余额");
    const availEqNum = optionalExchangeDecimal(usdtDetail.availEq, "OKX USDT 可用权益");
    const stgyEqNum = optionalExchangeDecimal(usdtDetail.stgyEq, "OKX USDT 策略权益", { nonNegative: true });
    const EPS = 1e-8;
    if (cashBalNum !== undefined) {
      const impliedEq = cashBalNum + usdtUplNum;
      if ((usdtEqNum <= 0 && impliedEq > EPS) || impliedEq > usdtEqNum + EPS) {
        throw new Error("OKX USDT 账户权益(eq)与现金余额口径不一致，禁止回退伪造正权益");
      }
    }
    // Account availEq is USD across all currencies. Only compare it to account totalEq.
    if (accountAvailEqNum !== undefined && (accountAvailEqNum < 0 ||
        (totalEqNum !== undefined && accountAvailEqNum > Math.max(0, totalEqNum) + EPS))) {
      throw new Error("OKX 账户可用权益(availEq)与账户总权益(totalEq)不一致");
    }
    // Both USDT fields are evidence even when availBal takes precedence for spending.
    for (const available of [availBalNum, availEqNum]) {
      if (available === undefined) continue;
      if (available < 0) throw new Error("OKX USDT 可用保证金不能为负数");
      if (available > Math.max(0, usdtEqNum) + EPS) {
        throw new Error("OKX USDT 可用保证金超过账户权益(eq)，账户数据不一致，禁止放行");
      }
    }
    const accountAvailEqInUsdt =
      accountAvailEqNum !== undefined && usdtEqNum > 0 && usdtEqUsdNum !== undefined && usdtEqUsdNum > 0
        ? (accountAvailEqNum * usdtEqNum) / usdtEqUsdNum
        : undefined;
    if (accountAvailEqInUsdt !== undefined && !Number.isFinite(accountAvailEqInUsdt)) {
      throw new Error("OKX 账户可用权益换算 USDT 失败");
    }
    const verifiedUsdtAvailable = availBalNum ?? availEqNum ?? null;
    const rawAvailableNum = verifiedUsdtAvailable ?? accountAvailEqInUsdt ?? 0;
    if (verifiedUsdtAvailable === null && rawAvailableNum > Math.max(0, usdtEqNum) + EPS) {
      throw new Error("OKX 账户级可用权益无法核实为 USDT 可用保证金");
    }

    if (totalEqNum !== undefined && totalEqNum <= 0 && (usdtEqNum > 0 || (cashBalNum !== undefined && cashBalNum + usdtUplNum > EPS))) {
      throw new Error("OKX 账户总权益(totalEq)非正且与 USDT 权益口径矛盾，禁止放行增仓");
    }
    if (usdtEqUsdNum !== undefined && ((usdtEqNum > 0 && usdtEqUsdNum <= 0) || (usdtEqNum <= 0 && usdtEqUsdNum > EPS))) {
      throw new Error("OKX USDT 美元权益(eqUsd)与 USDT 权益(eq)符号不一致，禁止放行增仓");
    }

    const orderMarginNum = optionalExchangeDecimal(usdtDetail.ordFrozen, "OKX USDT 挂单冻结保证金", { nonNegative: true }) ?? 0;
    const imrNum = optionalExchangeDecimal(usdtDetail.imr, "OKX USDT 初始保证金", { nonNegative: true });
    const frozenNum = optionalExchangeDecimal(usdtDetail.frozenBal, "OKX USDT 冻结余额", { nonNegative: true }) ?? 0;
    // positionMargin 优先取 imr，避免与 orderMargin(ordFrozen) 重叠统计
    const positionMarginNum = imrNum !== undefined
      ? imrNum
      : Math.max(0, frozenNum - orderMarginNum);
    const realWalletBalanceUsdt =
      cashBalNum !== undefined
        ? cashBalNum
        : explicitUsdtUplNum !== undefined
          ? usdtEqNum - explicitUsdtUplNum
          : null;

    // 合法零/负权益账户：保留真实余额与保护语义（上游 equity <= 0 自动阻断增仓）
    if (usdtEqNum <= 0) {
      return {
        currency: "USDT",
        total: String(usdtEqNum - usdtUplNum),
        available: String(Math.min(rawAvailableNum, 0)),
        positionMargin: String(positionMarginNum),
        orderMargin: String(orderMarginNum),
        unrealisedPnl: String(usdtUplNum),
        uplMissing,
        dashboardBalance: {
          walletBalanceUsdt: realWalletBalanceUsdt,
          availableBalanceUsdt: verifiedUsdtAvailable !== null ? Math.min(verifiedUsdtAvailable, 0) : null,
          equityCurrency: "USDT" as const,
        },
      };
    }

    // 正权益账户必须同时提供正的 totalEq 与 eqUsd 才能核实跨币种总权益（统一换算为 USDT）
    // 缺关键字段时保留真实展示余额与保护语义，但不提供可用于增仓预算放行的 total/available（上游必然阻断增仓）。
    // 仅当同次快照严格满足硬止损上界数学证明前提时，附带只读 okxUsdtEquityUpperBound（严禁用于展示/记录/增仓）：
    //   1) 唯一 USDT 分账行，eq > 0 经严格十进制核实；
    //   2) cashBal 与 upl 均显式提供（无补零）且严格闭环 |cashBal + upl - eq| <= 1e-8；
    //   3) 无策略附加权益（stgyEq 未提供或 === 0），且其他已提供字段无冲突；
    //   4) 本项目有效权益定义为 min(usdtEq, totalEqInUsdt) <= usdtEq 恒成立。
    if (totalEqNum === undefined || usdtEqUsdNum === undefined) {
      const canProveUsdtUpperBound =
        (accountAvailEqNum === undefined || totalEqNum !== undefined) &&
        cashBalNum !== undefined &&
        explicitUsdtUplNum !== undefined &&
        Math.abs((cashBalNum + explicitUsdtUplNum) - usdtEqNum) <= EPS &&
        (stgyEqNum === undefined || stgyEqNum === 0);
      return {
        currency: "USDT",
        total: undefined,
        available: undefined,
        positionMargin: String(positionMarginNum),
        orderMargin: String(orderMarginNum),
        unrealisedPnl: String(usdtUplNum),
        uplMissing,
        dashboardBalance: {
          walletBalanceUsdt: realWalletBalanceUsdt,
          availableBalanceUsdt: verifiedUsdtAvailable,
          equityCurrency: null,
        },
        ...(canProveUsdtUpperBound ? { okxUsdtEquityUpperBound: usdtEqNum } : {}),
      };
    }

    const totalEqInUsdt = totalEqNum === usdtEqUsdNum
      ? usdtEqNum
      : (totalEqNum * usdtEqNum) / usdtEqUsdNum;
    if (!Number.isFinite(totalEqInUsdt) || totalEqInUsdt <= 0) {
      throw new Error("OKX 账户总权益换算 USDT 失败，禁止放行增仓");
    }

    // 保守收口：取 USDT 分账权益与账户级总权益（已统一为 USDT）的较小值
    const effectiveEquityUsdt = Math.min(usdtEqNum, totalEqInUsdt);
    const totalNum = effectiveEquityUsdt - usdtUplNum;
    const availableNum = Math.min(rawAvailableNum, Math.max(0, effectiveEquityUsdt));
    return {
      currency: "USDT",
      okxConversion: { usdtEquity: usdtEqNum, usdEquity: usdtEqUsdNum },
      total: String(totalNum),
      available: String(availableNum),
      positionMargin: String(positionMarginNum),
      orderMargin: String(orderMarginNum),
      unrealisedPnl: String(usdtUplNum),
      uplMissing,
      dashboardBalance: {
        walletBalanceUsdt: realWalletBalanceUsdt,
        availableBalanceUsdt: verifiedUsdtAvailable !== null ? Math.min(verifiedUsdtAvailable, Math.max(0, effectiveEquityUsdt)) : null,
        equityCurrency: "USDT" as const,
      },
    };
  }

  /**
   * 获取当前全部持仓（重试统一由 request 管理）
   */
  private positionsCache?: OkxPositionSnapshot;
  private positionsInFlight: Promise<OkxPositionSnapshot> | null = null;
  private positionsGeneration = 0;
  private positionsReadSequence = 0;
  private positionsLatestOutcome?:
    | OkxPositionSnapshot
    | { seq: number; generation: number; ok: false; error: unknown };
  private invalidatePositionsCache(): void {
    this.positionsGeneration++;
    this.positionsCache = undefined;
    this.positionsInFlight = null;
    this.positionsLatestOutcome = undefined;
  }

  private async submitPositionOrder(endpoint: string, body: Record<string, unknown>, beforeSend?: () => void | Promise<void>): Promise<any> {
    this.invalidatePositionsCache();
    try { return await this.request("POST", endpoint, undefined, body, beforeSend); }
    finally {
      // A timeout can follow a fill. Invalidate on every outcome, without replaying the write.
      this.invalidatePositionsCache();
    }
  }

  async getPositions(_retries: number = 2, options?: { forceRefresh?: boolean }): Promise<ExchangePosition[]> {
    const forceRefresh = options?.forceRefresh === true;
    const current = (snapshot: OkxPositionSnapshot) => {
      const age = Date.now() - snapshot.ts;
      return snapshot === this.positionsCache && snapshot === this.positionsLatestOutcome &&
        snapshot.generation === (this.positionsGeneration ?? 0) && snapshot.seq === this.positionsReadSequence &&
        age >= 0 && age < 1500;
    };
    // Check after each caller's final await. A write or refresh may have intervened since publication.
    const deliver = (snapshot: OkxPositionSnapshot) => {
      if (!current(snapshot)) {
        const readSuperseded = snapshot.generation === (this.positionsGeneration ?? 0) &&
          snapshot.seq < (this.positionsReadSequence ?? 0);
        throw new PositionSnapshotInvalidatedError(
          "OKX 持仓快照在返回前已失效或过期，需重新核验持仓",
          readSuperseded ? "read_superseded" : "write_or_stale",
        );
      }
      return snapshot.data;
    };
    const cached = this.positionsCache;
    if (!forceRefresh && cached && current(cached)) return deliver(await cached);
    if (!forceRefresh && this.positionsInFlight) return deliver(await this.positionsInFlight);
    const generation = this.positionsGeneration ?? 0;
    const sequence = (this.positionsReadSequence = (this.positionsReadSequence ?? 0) + 1);
    // Once verification starts, its failure must not resurrect the previous snapshot.
    this.positionsCache = undefined;
    const task = (async () => {
      let filteredPositions: any[];
      try {
        const data = await this.request("GET", "/api/v5/account/positions", { instType: "SWAP" });
        if (generation !== (this.positionsGeneration ?? 0))
          throw new PositionSnapshotInvalidatedError("OKX 持仓查询期间发生下单，旧快照已失效，需重新核验持仓");
        if (!Array.isArray(data)) throw new Error("OKX 持仓响应格式异常，无法确认账户仓位");
        const validatedRows: Array<{ raw: any; instId: string; rawPos: number }> = [];
        for (const row of data) {
          if (!row || typeof row !== "object" || Array.isArray(row))
            throw new Error("OKX 持仓快照包含无效记录，无法确认账户仓位");
          const instId = row.instId;
          const instMatch = typeof instId === "string" && !/[a-z]/.test(instId)
            ? OKX_SWAP_INST_ID_PATTERN.exec(instId)
            : null;
          if (!instMatch)
            throw new Error("OKX SWAP 持仓合约格式无效，不能当作空仓");
          const quote = instMatch[2];
          if (quote !== "USDT" && !OKX_KNOWN_NON_USDT_SWAP_QUOTES.has(quote))
            throw new Error(`OKX SWAP 持仓包含未知产品标识 (${instId})，不能当作空仓`);
          const rawPos = exchangeDecimal(row.pos, "OKX 持仓数量");
          if (row.posSide !== undefined) {
            if (typeof row.posSide !== "string" || !OKX_POSITION_SIDES.has(row.posSide))
              throw new Error("OKX 持仓方向无效，不能当作空仓");
            if ((row.posSide === "long" || row.posSide === "short") && rawPos < 0)
              throw new Error("OKX 双向持仓方向与数量符号不一致，不能当作空仓");
          }
          optionalExchangeDecimal(row.lever, "OKX 持仓杠杆", { nonNegative: true });
          optionalExchangeDecimal(row.avgPx, "OKX 持仓开仓均价");
          optionalExchangeDecimal(row.markPx, "OKX 持仓标记价格");
          optionalExchangeDecimal(row.liqPx, "OKX 持仓强平价格");
          optionalExchangeDecimal(row.upl, "OKX 持仓未实现盈亏");
          optionalExchangeDecimal(row.realizedPnl, "OKX 持仓已实现盈亏");
          optionalExchangeDecimal(row.imr, "OKX 持仓初始保证金");
          optionalExchangeDecimal(row.margin, "OKX 持仓保证金");
          optionalExchangeDecimal(row.notionalUsd, "OKX 持仓名义价值");
          validatedRows.push({ raw: row, instId, rawPos });
        }
        if (data.length > 0) {
          logger.info(`OKX 原始持仓数据 (${data.length} 个):`,
            data.slice(0, 3).map((p: any) => ({ instId: p.instId, pos: p.pos, posSide: p.posSide, avgPx: p.avgPx, notionalUsd: p.notionalUsd, margin: p.margin, lever: p.lever }))
          );
        }
        filteredPositions = validatedRows
          .filter(({ instId, rawPos }) => {
            // 仅保留 USDT 永续合约非零仓位，防止币本位/USDC 合约混入破坏风控与止损
            return isUsdtSwapInstId(instId) && rawPos !== 0;
          })
          .map(({ raw: p, instId, rawPos }) => {
            const gateContract = this.toGateContract(instId);
            const size = p.posSide === "short" ? -Math.abs(rawPos) : p.posSide === "long" ? Math.abs(rawPos) : rawPos;
            const cached = this.contractInfoCache?.get(instId);
            const age = cached && Date.now() - cached.ts;
            const info = cached && age !== undefined && age >= 0 && age < OKX_CONTRACT_INFO_TTL_MS ? cached.data : undefined;
            const exposure = positionExposure("okx", size, p, info);
            if (this.rejectedContracts?.has(instId) || (info && info.instId !== instId)) exposure.invalid = true;
            const result = {
              exposure,
              contract: gateContract,
              size: size.toString(),
              positionSide: p.posSide,
              leverage: p.lever,
              entryPrice: p.avgPx,
              markPrice: p.markPx,
              liqPrice: p.liqPx || "0",
              unrealisedPnl: p.upl,
              realisedPnl: p.realizedPnl || "0",
              margin: String(exposure.marginUsdt ?? "0"),
              notionalUsd: p.notionalUsd,
            };
            return result;
          });
      } catch (error) {
        if (
          !(error instanceof PositionSnapshotInvalidatedError) &&
          generation === (this.positionsGeneration ?? 0) &&
          sequence >= (this.positionsLatestOutcome?.seq ?? 0)
        ) {
          this.positionsCache = undefined;
          this.positionsLatestOutcome = { seq: sequence, generation, ok: false, error };
        }
        throw error;
      }

      const currentGeneration = this.positionsGeneration ?? 0;
      const currentSeq = this.positionsReadSequence ?? 0;
      const latest = this.positionsLatestOutcome;
      if (generation !== currentGeneration || sequence < currentSeq) {
        if (latest && latest.seq > sequence && !latest.ok) {
          if (latest.error instanceof ExchangeReadUnavailableError) {
            throw new ExchangeReadUnavailableError(`OKX 更新的持仓查询不可用，旧快照已作废: ${latest.error.message}`);
          }
          const reason = latest.error instanceof Error ? latest.error.message : String(latest.error);
          throw new Error(`OKX 更新的持仓快照校验失败，旧快照已失效不可用: ${reason}`);
        }
        if (!forceRefresh && latest?.ok && latest.seq > sequence && current(latest)) return latest;
        const readSuperseded = generation === currentGeneration && sequence < currentSeq;
        throw new PositionSnapshotInvalidatedError(
          "OKX 持仓旧读期间已失效或更新快照未就绪/已过期，旧快照已作废，需重新核验持仓",
          readSuperseded ? "read_superseded" : "write_or_stale",
        );
      }

      const snapshot: OkxPositionSnapshot = { seq: sequence, generation, ok: true, data: filteredPositions, ts: Date.now() };
      this.positionsCache = snapshot;
      this.positionsLatestOutcome = snapshot;
      return snapshot;
    })();
    this.positionsInFlight = task;
    try {
      return deliver(await task);
    } finally {
      if (this.positionsInFlight === task) this.positionsInFlight = null;
    }
  }

  /**
   * 串行校验并确保账户处于双向持仓（long_short_mode），绝不遇错永久缓存成功
   */
  async setPositionMode(posMode: "long_short_mode" | "net_mode" = "long_short_mode"): Promise<void> {
    const run = async () => {
      this.preparationGeneration++;
      const configRows = await this.request("GET", "/api/v5/account/config");
      const currentMode = Array.isArray(configRows) ? configRows[0]?.posMode : undefined;
      if (currentMode === posMode) {
        this.positionModeSet = true;
        return;
      }
      logger.info(`切换 OKX 持仓模式: ${currentMode || "unknown"} -> ${posMode}`);
      try {
        await this.request("POST", "/api/v5/account/set-position-mode", undefined, { posMode });
      } catch (error: any) {
        // 写后重新读回核验，防止并发竞态或“已是目标模式”误报
        const verifyRows = await this.request("GET", "/api/v5/account/config").catch(() => null);
        if (Array.isArray(verifyRows) && verifyRows[0]?.posMode === posMode) {
          this.positionModeSet = true;
          return;
        }
        this.positionModeSet = false;
        throw new OrderNotSubmittedError(`OKX 持仓模式未确认为 ${posMode}（当前: ${currentMode || "unknown"}）: ${error?.message || error}`);
      }
      const afterRows = await this.request("GET", "/api/v5/account/config");
      if (!Array.isArray(afterRows) || afterRows[0]?.posMode !== posMode) {
        this.positionModeSet = false;
        throw new OrderNotSubmittedError(`OKX 持仓模式写后核验失败，预期 ${posMode}，实际 ${afterRows?.[0]?.posMode || "unknown"}`);
      }
      this.positionModeSet = true;
    };
    const next = (this.modeSetupTail ?? Promise.resolve()).then(run, run);
    this.modeSetupTail = next.catch(() => {});
    await next;
  }

  /**
   * 下单 - 开仓或平仓
   */
  async placeOrder(params: {
    beforeSend?: () => void | Promise<void>;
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
  }): Promise<any> {
    const instId = this.toOkxContract(params.contract);
    
    // 验证 size 与 clientOrderId 参数
    if (params.size === 0 || !Number.isFinite(params.size)) {
      throw new OrderNotSubmittedError(`Invalid order size: ${params.size}. Size must be a non-zero finite number.`);
    }
    if (params.clientOrderId !== undefined && !isValidOkxClientOrderId(params.clientOrderId)) {
      throw new OrderNotSubmittedError(`OKX clientOrderId 不合规（仅允许 1-32 位字母数字）: ${params.clientOrderId}`);
    }
    
    try {
      const prepared = this.preparedSubmission?.getStore();
      let contractInfo: any;
      let effectiveBeforeSend = params.beforeSend;
      if (prepared) {
        if (prepared.consumed || prepared.key !== this.preparationKey(params)) {
          throw new OrderNotSubmittedError("OKX 下单参数与 withOrderPreparation 准备快照不匹配或已被消费");
        }
        this.assertPreparationFresh(prepared);
        prepared.consumed = true;
        contractInfo = structuredClone(prepared.metadata);
        effectiveBeforeSend = async () => {
          this.assertPreparationFresh(prepared);
          await params.beforeSend?.();
          this.assertPreparationFresh(prepared);
        };
      } else {
        try {
          if (!params.reduceOnly) {
            await this.assertTradingInstrumentAvailable(params.contract);
            await this.setPositionMode("long_short_mode");
            if (params.expectedLeverage !== undefined) {
              const cfg = await this.getTradingConfiguration(params.contract);
              if (!cfg.hedgeMode || cfg.marginType !== "CROSSED" || cfg.leverage !== params.expectedLeverage) {
                throw new OrderNotSubmittedError(
                  `OKX 下单前交易配置校验失败: hedgeMode=${cfg.hedgeMode}, marginType=${cfg.marginType}, leverage=${cfg.leverage}, expected=${params.expectedLeverage}`,
                );
              }
            }
          }
          contractInfo = await this.getContractInfo(params.contract);
        } catch (preError) {
          throw preError instanceof OrderNotSubmittedError ? preError : new OrderNotSubmittedError(preError);
        }
      }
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
      if (params.reduceOnly && normalizedAbsSize > 0 && Number.isFinite(minSize) && minSize > 0 && normalizedAbsSize < minSize) {
        throw new OrderNotSubmittedError(`OKX 减仓数量 ${normalizedAbsSize} 低于合约最小下单量 ${minSize}`);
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
          const data = await this.submitPositionOrder("/api/v5/trade/close-position", closePositionRequest, effectiveBeforeSend);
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
        throw new OrderNotSubmittedError(`Invalid OKX order size after lot normalization: raw=${params.size}, lotSize=${lotSize}`);
      }
      const normalizedSize = params.size > 0 ? normalizedAbsSize : -normalizedAbsSize;
      // 确定订单方向和持仓方向
      const side = normalizedSize > 0 ? "buy" : "sell";
      const posSide = params.reduceOnly 
        ? (normalizedSize > 0 ? "short" : "long") // 平仓时方向相反
        : (normalizedSize > 0 ? "long" : "short"); // 开仓时方向一致
      
      // OKX 将 Post-Only / IOC / FOK 表示为 ordType；只有带价格时才使用限价族订单。
      const tif = String(params.tif || "").trim().toLowerCase();
      let ordType = "market";
      let px = "";
      
      if (params.price && params.price > 0) {
        if (tif === "gtx" || tif === "post_only" || tif === "poc") {
          ordType = "post_only";
        } else if (tif === "ioc" || tif === "fok") {
          ordType = tif;
        } else {
          ordType = "limit";
        }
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
      
      const data = await this.submitPositionOrder("/api/v5/trade/order", order, effectiveBeforeSend);
      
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
      for (const historyPath of ["/api/v5/trade/orders-history", "/api/v5/trade/orders-history-archive"]) {
        const history = await this.request("GET", historyPath, { instType: "SWAP", instId, limit: "100" }).catch(() => null);
        const rows = Array.isArray(history) ? history.filter(matches) : [];
        if (rows.length !== 1) continue;
        const [order] = rows;
        if (!["filled", "canceled", "mmp_canceled"].includes(order.state)) continue;
        const normalized = this.normalizeOrder(order);
        if (Number(normalized.filled) > 0 && !(Number.isFinite(Number(order.avgPx)) && Number(order.avgPx) > 0))
          continue;
        logger.info({ contract: instId, state: order.state, historyPath }, "OKX 订单详情繁忙，已从订单历史核验同一订单终态");
        return order;
      }
      throw error;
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

      let status: string;
      if (order.state === "live" || order.state === "partially_filled") status = "open";
      else if (order.state === "filled") status = "finished";
      else if (order.state === "canceled" || order.state === "mmp_canceled") status = "cancelled";
      else throw new Error(`OKX 未知订单状态: ${order.state}`);
      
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
        reduceOnly: order.reduceOnly === "true" || order.reduceOnly === true,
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
      const targetContract = contract || (await this.getOrder(orderId)).contract;
      const instId = this.toOkxContract(targetContract);
      
      const data = await this.request("POST", "/api/v5/trade/cancel-order", undefined, {
        instId,
        ordId: orderId,
      });
      
      if (!data || data.length === 0) {
        throw new Error("Cancel order failed");
      }
      
      const result = data[0];
      
      if (result.sCode !== "0") {
        throw new Error(`Cancel failed: ${result.sMsg} (sCode: ${result.sCode})`);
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
   * 获取所有活跃条件单（完整分页，供账户熔断解除与风控核验）
   */
  async getOpenConditionalOrders(contract?: string): Promise<any[]> {
    const pending: any[] = [];
    const instId = contract ? this.toOkxContract(contract) : undefined;
    let reads = 0;
    for (const ordType of OKX_PENDING_ALGO_TYPES) {
      let after = "";
      const seen = new Set<string>();
      for (let page = 0; page < 50; page++) {
        if (quoteExpiresAt() !== undefined && ++reads > 16)
          throw new Error("OKX 条件单分页超过增险核验预算");
        const rows = await this.request("GET", "/api/v5/trade/orders-algo-pending", {
          instType: "SWAP",
          ordType,
          limit: "100",
          ...(instId ? { instId } : {}),
          ...(after ? { after } : {}),
        });
        if (!Array.isArray(rows)) throw new Error("OKX 条件单核验返回格式异常");
        for (const row of rows) {
          const id = exchangeIdentifier(row.algoId);
          if (seen.has(id)) throw new Error("OKX 条件单分页重复");
          seen.add(id);
          pending.push(row);
        }
        if (rows.length < 100) break;
        if (page === 49 || rows.length > 100) throw new Error("OKX 条件单列表不完整");
        after = exchangeIdentifier(rows.at(-1)?.algoId);
      }
    }
    return pending;
  }

  async getPendingOrderRisk(options?: { entry?: boolean }) {
    if (!options?.entry) return okxPendingOrderRisk((path, params) => this.request("GET", path, params));
    let reads = 0;
    return boundedPendingRead(() => okxPendingOrderRisk((path, params) => {
      if (++reads > 17) throw new Error("OKX 挂单分页超过增险核验预算");
      return this.request("GET", path, params);
    }));
  }

  async getProtectiveStopByClientId(contract: string, clientOrderId: string) {
    const rows = await this.request("GET", "/api/v5/trade/order-algo", { algoClOrdId: clientOrderId });
    if (!Array.isArray(rows)) throw new Error("OKX 保护单客户端标识查询返回格式异常");
    if (rows.length > 1) throw new Error("OKX 保护单客户端标识不一致或结果不唯一");
    if (rows.length === 1) {
      if (rows[0].algoClOrdId !== clientOrderId) throw new Error("OKX 保护单客户端标识不一致或结果不唯一");
      return okxProtectiveStop(rows, contract, exchangeIdentifier(rows[0].algoId));
    }
    // 活动列表未找到（含 51603 返回 []）时，回查历史终态，防止触发/已撤保护单卡死恢复链路
    const scope = { ordType: "conditional", instId: this.toOkxContract(contract) };
    for (const state of ["effective", "canceled", "order_failed"]) {
      const historyRows = await this.request("GET", "/api/v5/trade/orders-algo-history", { ...scope, state, limit: "100" });
      if (!Array.isArray(historyRows)) throw new Error("OKX 保护单历史列表格式异常");
      const matches = historyRows.filter((r: any) => r?.algoClOrdId === clientOrderId);
      if (matches.length > 1) throw new Error("OKX 保护单客户端标识历史结果不唯一");
      if (matches.length === 1) {
        return okxProtectiveStop(matches, contract, exchangeIdentifier(matches[0].algoId));
      }
    }
    return null;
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
        
        const filled = parseFloat(order.accFillSz || "0");
        let left = parseFloat(order.sz || "0") - filled;
        if (order.side === "sell") {
          left = -left;
        }
        
        return {
          id: order.ordId,
          clientOrderId: order.clOrdId || "",
          contract: gateContract,
          positionSide: order.posSide,
          size: size.toString(),
          left: left.toString(),
          filled: filled.toString(),
          price: order.px || "0",
          status: "open",
          is_reduce_only: order.reduceOnly === "true" || order.reduceOnly === true,
          order_type: order.ordType,
          tif: order.ordType === "post_only" ? "GTX" : String(order.ordType || "limit").toUpperCase(),
          create_time: parseInt(order.cTime) / 1000,
        };
      });
    } catch (error: any) {
      logger.error("获取未成交订单失败:", error);
      throw error;
    }
  }

  /**
   * 设置仓位杠杆：先确保双向全仓，写入后强制读回核验，绝不静默吞错
   */
  async setLeverage(contract: string, leverage: number): Promise<any> {
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 150) {
      throw new Error(`OKX 杠杆参数无效: ${leverage}`);
    }
    this.preparationGeneration++;
    await this.setPositionMode("long_short_mode");
    const current = await this.getTradingConfiguration(contract).catch(() => null);
    if (current && current.hedgeMode && current.marginType === "CROSSED" && current.leverage === leverage) {
      return { leverage: String(current.leverage), maxNotionalValue: current.maxNotionalValue };
    }
    const instId = this.toOkxContract(contract);
    logger.info(`设置 OKX ${contract} 全仓杠杆为 ${leverage}x`);
    const data = await this.request("POST", "/api/v5/account/set-leverage", undefined, {
      instId,
      lever: leverage.toString(),
      mgnMode: "cross",
    });
    if (!Array.isArray(data) || data.length === 0) {
      throw new Error(`OKX 设置杠杆失败 (${contract}): empty response`);
    }
    const result = data[0];
    if (result.sCode !== undefined && result.sCode !== "0") {
      throw new Error(`OKX 设置杠杆失败 (${contract}): ${result.sMsg} (sCode: ${result.sCode})`);
    }
    const verified = await this.getTradingConfiguration(contract);
    if (!verified.hedgeMode || verified.marginType !== "CROSSED" || verified.leverage !== leverage) {
      throw new Error(
        `OKX 设置杠杆写后核验不符 (${contract}): hedgeMode=${verified.hedgeMode}, marginType=${verified.marginType}, leverage=${verified.leverage}, expected=${leverage}`,
      );
    }
    return {
      leverage: String(verified.leverage),
      maxNotionalValue: verified.maxNotionalValue,
    };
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

  async getContractInfo(contract: string, bypassCache = false): Promise<any> {
    const prepared = this.preparedSubmission?.getStore();
    if (!bypassCache && prepared && prepared.contract === contract) {
      return structuredClone(prepared.metadata);
    }
    const instId = this.toOkxContract(contract);
    const now = Date.now();
    const match = OKX_SWAP_INST_ID_PATTERN.exec(instId);
    if (!match || match[2] !== "USDT") throw new Error("Invalid OKX USDT swap identifier");
    const name = this.toGateContract(instId);
    const cached = this.contractInfoCache?.get(instId);
    if (cached && (cached.data.instId !== instId || cached.data.name !== name)) {
      this.contractInfoCache.delete(instId);
      this.rejectedContracts.add(instId);
      this.invalidatePositionsCache();
      throw new Error("OKX contract cache identity mismatch");
    }
    if (!bypassCache && cached && now >= cached.ts && now - cached.ts < OKX_CONTRACT_INFO_TTL_MS) {
      return structuredClone(cached.data);
    }
    // Only the latest request for this instrument can publish or reject its specification.
    const read = (this.contractReads.get(instId) ?? 0) + 1;
    this.contractReads.set(instId, read);
    let received = false;
    try {
      const data = await this.request("GET", "/api/v5/public/instruments", {
        instType: "SWAP",
        instId,
      });
      
      if (this.contractReads.get(instId) !== read) throw new Error("Superseded OKX specification");
      received = true;
      const info = Array.isArray(data) && data.length === 1 ? data[0] : undefined;
      if (!info || info.instId !== instId || (info.instType !== undefined && info.instType !== "SWAP")
        || info.ctType !== "linear" || info.settleCcy !== "USDT" || info.ctValCcy !== match[1]
        || (info.baseCcy && info.baseCcy !== match[1]) || (info.quoteCcy && info.quoteCcy !== "USDT")
        || (info.uly && info.uly !== match[1] + "-USDT") || (info.instFamily && info.instFamily !== match[1] + "-USDT")
        || (info.ctMult != null && info.ctMult !== "" && exchangeDecimal(info.ctMult, "OKX ctMult") !== 1))
        throw new Error("OKX contract identity or denomination mismatch");
      const positive = (field: string) => {
        const value = exchangeDecimal(info[field], "OKX " + field);
        if (value <= 0) throw new Error("Invalid OKX " + field);
        return value;
      };
      const lotSize = positive("lotSz");
      const minSz = positive("minSz");
      for (const field of ["maxLmtSz", "maxMktSz"]) {
        if (info[field] != null && info[field] !== "" && positive(field) < minSz)
          throw new Error("Invalid OKX order size limits");
      }
      const normalized = {
        name, instId,
        contractType: info.ctType,
        multiplierCurrency: info.ctValCcy,
        settlementCurrency: info.settleCcy,
        maxLeverage: Number(info.lever),
        orderSizeMin: minSz,
        orderSizeMax: contractNumber(info.maxLmtSz),
        marketOrderSizeMin: minSz,
        marketOrderSizeMax: contractNumber(info.maxMktSz),
        marketLotSize: lotSize,
        minNotional: 0,
        quantoMultiplier: positive("ctVal"),
        lotSize,
        priceTick: positive("tickSz"),
        priceTickZeroAllowed: false,
      };
      if (this.rejectedContracts.delete(instId) || !cached || cached.data.quantoMultiplier !== normalized.quantoMultiplier
        || cached.data.lotSize !== lotSize || cached.data.priceTick !== normalized.priceTick) {
        this.positionsCache = undefined;
      }
      this.contractInfoCache?.set(instId, { data: normalized, ts: Date.now() });
      return structuredClone(normalized);
    } catch (error: any) {
      if (this.contractReads.get(instId) !== read) throw error;
      if (received) {
        this.contractInfoCache.delete(instId);
        this.rejectedContracts.add(instId);
        this.invalidatePositionsCache();
      }
      if (!bypassCache && cached && error instanceof ExchangeReadUnavailableError
        && Date.now() >= cached.ts && Date.now() - cached.ts < OKX_CONTRACT_INFO_STALE_TTL_MS) {
        logger.warn(`OKX 合约信息短暂不可用，降级使用缓存 (${contract})`);
        return structuredClone(cached.data);
      }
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
      if (Array.isArray(data) && data.length===0) {this.contractListCache=null;return [];}
      const instruments = (Array.isArray(data) ? data : []).filter((inst: any) => isUsdtSwapInstId(inst?.instId));
      if (instruments.length === 0) {
        throw new Error("OKX public/instruments 未返回有效的 USDT 永续合约列表");
      }
      this.contractListCache = {
        ts: Date.now(),
        contracts: new Set(instruments.map((inst: any) => String(inst.instId).toUpperCase())),
      };
      return instruments
        .filter((inst: any) => String(inst.state || "").toLowerCase() === "live")
        .map((inst: any) => {
          const gateContract = this.toGateContract(inst.instId);
          return {
            name: gateContract,
            instId: inst.instId,
            status: inst.state,
            listedAt: inst.listTime,
            instType: inst.instType,
            orderSizeMin: contractNumber(inst.minSz),
            orderSizeMax: contractNumber(inst.maxLmtSz),
            marketOrderSizeMax: contractNumber(inst.maxMktSz),
            lotSize: contractNumber(inst.lotSz),
            quantoMultiplier: contractNumber(inst.ctVal),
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
    const useRecentEndpoint = Date.now() - range.startTime <= 2.5 * 86400000;
    const fillEndpoint = useRecentEndpoint ? "/api/v5/trade/fills" : "/api/v5/trade/fills-history";
    const fills = await okxExecutionFills(contract, this.toOkxContract(contract), range,
      async params => {
        const rows = await this.request("GET", fillEndpoint, params);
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
    // 近 6 天内使用实时 bills 消除 bills-archive 归档延迟，跨 7 天自动切 bills-archive
    const endpoint = Date.now() - range.startTime <= 6 * 86400000
      ? "/api/v5/account/bills"
      : "/api/v5/account/bills-archive";
    return okxFundingPayments(range, params => this.request("GET", endpoint, params));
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
   * 获取未平仓合约（Open Interest，统一返回基础币数量口径 oiCcy）
   */
  async getOpenInterest(contract: string): Promise<{ openInterest: number; timestamp?: number }> {
    try {
      const instId = this.toOkxContract(contract);
      const data = await this.request("GET", "/api/v5/public/open-interest", { instType: "SWAP", instId });
      const row = Array.isArray(data) ? data[0] : data;
      const oiCcy = parseFloat(row?.oiCcy || "");
      const oiRaw = parseFloat(row?.oi || row?.openInterest || "0");
      const oi = Number.isFinite(oiCcy) && oiCcy > 0 ? oiCcy : oiRaw;
      const ts = parseInt(row?.ts || String(Date.now()), 10);
      return { openInterest: Number.isFinite(oi) ? oi : 0, timestamp: ts };
    } catch (error: any) {
      logger.warn(`获取 ${contract} OI 失败: ${error?.message || error}`);
      return { openInterest: 0, timestamp: Date.now() };
    }
  }

  /**
   * 获取 Rubik 多空比（按账户）
   */
  async getLongShortAccountRatio(ccy: string, period: string = "5m", begin?: number, end?: number, limit?: number): Promise<any[]> {
    try {
      const params: Record<string, any> = { ccy, period };
      if (begin) params.begin = begin;
      if (end) params.end = end;
      if (limit) params.limit = limit;
      const data = await this.request("GET", "/api/v5/rubik/stat/contracts/long-short-account-ratio", params);
      const normalized = parseOkxRubikRatioRows(data);
      const maxPoints = Number.isFinite(limit as number) ? (limit as number) : Number.parseInt(process.env.RUBIK_RATIO_LIMIT || "24");
      const safeN = Number.isFinite(maxPoints) && maxPoints > 0 ? maxPoints : 24;
      return normalized.slice(-safeN);
    } catch (error: any) {
      logger.warn(`获取 Rubik 账户多空比失败: ${ccy} ${period} - ${error?.message || error}`);
      return [];
    }
  }

  /**
   * 获取 Rubik 多空比（大户持仓/账户多空比）
   */
  async getLongShortPositionRatio(ccy: string, period: string = "5m", begin?: number, end?: number, limit?: number): Promise<any[]> {
    const instId = this.toOkxContract(`${ccy.replace(/_USDT$/i, "")}_USDT`);
    const topTraderParams: Record<string, any> = { instId, period };
    if (begin) topTraderParams.begin = begin;
    if (end) topTraderParams.end = end;
    if (limit) topTraderParams.limit = limit;
    const maxPoints = Number.isFinite(limit as number) ? (limit as number) : Number.parseInt(process.env.RUBIK_RATIO_LIMIT || "24");
    const safeN = Number.isFinite(maxPoints) && maxPoints > 0 ? maxPoints : 24;
    try {
      const data = await this.request("GET", "/api/v5/rubik/stat/contracts/long-short-position-ratio-contract-top-trader", topTraderParams);
      return parseOkxRubikRatioRows(data).slice(-safeN);
    } catch (error: any) {
      logger.warn(`获取 Rubik 精英持仓多空比失败，回退账户多空比: ${ccy} ${period} - ${error?.message || error}`);
      return this.getLongShortAccountRatio(ccy, period, begin, end, limit);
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
