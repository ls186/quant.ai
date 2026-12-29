import { positionExposure, type ExchangePosition } from "./positionExposure";
import { readReductionPositions, UnsupportedBinanceExposure } from "./reductionPositions";
import {timedRequest} from "../marketDiscovery/cost";
import { observedFundingRate } from "./fundingRateHistory";
import { installExecutionCostObserver } from "./executionCostEvidence";
import {recordExecutionClock} from './executionClockEvidence';
import { captureReadProvenance, recordBinancePublicRead, replayReadProvenance } from "./readProvenance";
import { parseMarkPrice } from "./markPriceObservation";
import { floorOrderQuantity, contractNumber, readContractQuantityRules, meetsMinimumNotional, alignContractPrice, formatOrderDecimal } from "../utils/orderUtils";
import { getExchangeCapabilities } from "./exchangeCapabilities";
import { binanceContractInfo } from "./binanceContractInfo";
import { loadSettledFundingRates } from "./fundingRateHistory";
import { createRequire } from "node:module";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { exchangeDecimal, optionalExchangeDecimal } from "../utils/exchangeDecimal";
import { UnavailableMarginError, ExchangeReadUnavailableError, PositionSnapshotInvalidatedError } from "./exchangeReadFailure";
import { binanceExecutionFills, type ExecutionFillRange } from "./executionFills";
import { binanceFundingPayments } from "./fundingPayments";
import { parseBinanceSignedJson } from "./binanceSignedJson";
import { binanceOrderReducesExposure, binancePendingOrderRisk } from "./pendingOrderRisk";
import { binanceProtectiveStop } from "./protectiveStopDetails";
import {
  ProtectiveStopAlreadyExistsError,
  ProtectiveStopPositionMissingError,
  ProtectiveStopTriggerCrossedError,
} from "./protectiveStopConflict";
import { binancePrivateRestBaseUrl, binancePublicRestBaseUrls } from "./binanceEndpointConfig";
import { OrderNotSubmittedError, checkOrderBeforeSend } from "./orderSubmissionError";
import { OrderLookupNotFoundError } from "./orderLookupNotFound";
import { nativeReductionDispatch, ReductionClockRejection } from "./nativeReductionDispatch";
import { createHash, createHmac } from "crypto";
import { binanceUsdtRiskEnabled, readBinanceNativeUsdt, type BinanceUsdtRiskAccount } from "./binanceUsdtRisk";
import { AsyncLocalStorage } from "node:async_hooks";
import type { IExchangeClient } from "./exchangeClient";
import { createLogger } from "../utils/loggerUtils";
import { tradingErrorMessage } from "../utils/tradingErrorMessage";
import { RISK_PARAMS } from "../config/riskParams";
import { getBinanceWebSocketClient } from "./binanceWebSocket";
import { candleDurationMs } from "../utils/candleTiming";
import { binancePublicGroup,publicWeight,exchangeRateLimiter, noteExchangeRateLimit, type ExchangeEndpointGroup } from "./exchangeRateLimiter";

const logger = createLogger({ name: "binance-client", level: "info" });
type ExchangeInfoRead = Awaited<ReturnType<typeof captureReadProvenance<any>>>;
const exchangeInfoCache = new Map<boolean, { read: ExchangeInfoRead; expiresAt: number; staleUntil: number }>();
const exchangeInfoInFlight = new Map<boolean, Promise<ExchangeInfoRead>>();

class PreparationReadTimeoutError extends OrderNotSubmittedError {}
const PREPARATION_MAX_AGE_MS = 2000;
const ACCOUNT_CONFIGURATION_PATH = "/fapi/v1/accountConfig";
const BINANCE_POSITION_SIDES = new Set(["BOTH", "LONG", "SHORT"]);
const BINANCE_SYMBOL_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;

function classifyBinanceEndpoint(endpoint: string, method = "GET"): ExchangeEndpointGroup {
  const group=binancePublicGroup(endpoint);
  if(group!=="other")return group;
  if (endpoint.includes("/exchangeInfo")) return "exchangeInfo";
  if (endpoint.includes("/klines")) return "candles";
  if (endpoint.includes("/depth")) return "orderbook";
  if (endpoint.includes("/fundingRate")) return "funding";
  if (endpoint.includes("/openInterest")) return "openInterest";
  if (endpoint.includes("/account") || endpoint.includes("/position") || endpoint.includes("/balance")) return "account";
  if (endpoint.includes("/leverage")) return "trading";
  if (endpoint.toLowerCase().includes("order")) {
    return method.toUpperCase() === "GET" ? "pendingOrders" : "trading";
  }
  return "other";
}

function binanceLookupMissing(error: unknown, endpoint: "/fapi/v1/order" | "/fapi/v1/algoOrder") {
  return error instanceof Error && error.message.startsWith(`Binance GET ${endpoint} failed: 400 (code -2013)`);
}

function binanceCcxtReadFailure(error: unknown, operation: string, secrets: string[]) {
  const { ExchangeNotAvailable, RequestTimeout, RateLimitExceeded, DDoSProtection, NetworkError } = createRequire(import.meta.url)("ccxt");
  return error instanceof ExchangeNotAvailable ||
    error instanceof RequestTimeout ||
    error instanceof RateLimitExceeded ||
    error instanceof DDoSProtection ||
    error instanceof NetworkError
    ? new ExchangeReadUnavailableError(`Binance ${operation} 暂不可用: ${tradingErrorMessage(error, secrets)}`) : error;
}

export function normalizeBinanceOrderQuantity(params: {quantity:number;stepSize:number;minQty:number;maxQty?:number}): number {
  const {quantity,stepSize,minQty}=params;
  if(!Number.isFinite(minQty)||minQty<=0)return 0;
  const result=floorOrderQuantity(quantity,stepSize,params.maxQty??quantity);
  return result>=minQty?result:0;
}

type BinancePositionSnapshot = { seq: number; generation: number; ok: true; data: any[]; ts: number };

function verifiedBinanceSpec(info: any, contract: string) {
  const symbol = contract.replace(/_USDT$/, "USDT");
  const matches = info?.symbols?.filter((row: any) => row?.symbol === symbol);
  const row = matches?.length === 1 && matches[0];
  const equity = row?.contractType === "TRADIFI_PERPETUAL" && row.underlyingType === "EQUITY";
  if (!row || !contract.endsWith("_USDT") || (!equity && row.contractType !== undefined && row.contractType !== "PERPETUAL")
    || (row.quoteAsset !== undefined && row.quoteAsset !== "USDT") || (row.marginAsset !== undefined && row.marginAsset !== "USDT")
    || (row.baseAsset !== undefined && row.baseAsset !== contract.slice(0, -5)))
    throw new Error("Binance contract identity mismatch");
  for (const [kind, key] of [["LOT_SIZE", "stepSize"], ["PRICE_FILTER", "tickSize"]]) {
    const filter = row.filters?.filter((item: any) => item?.filterType === kind);
    if (filter?.length !== 1 || exchangeDecimal(filter[0][key], kind) < 0)
      throw new Error("Invalid Binance " + kind);
  }
  const spec = binanceContractInfo(info, contract);
  if (!(spec.lotSize > 0)) throw new Error("Invalid Binance quantity step");
  return spec;
}

export class BinanceClient {
  private readonly rejectedContracts = new Set<string>();
  readonly capabilities = getExchangeCapabilities("binance");
  private exchange: any;
  private readonly isTestnet: boolean;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private modeSetupTail: Promise<unknown> = Promise.resolve();
  private preparationGeneration = 0;
  private readonly preparationReads = new AsyncLocalStorage<{ permits: Set<string>; deadlineAt: number; final?: boolean }>();
  private readonly preparedSubmission = new AsyncLocalStorage<{
    key: string;
    contract: string;
    metadata: any;
    amount: number;
    price: number;
    requestedAt: number;
    generation: number;
    consumed: boolean;
    rateReserved: boolean;
  }>();

  private preparationKey(params: Parameters<IExchangeClient['placeOrder']>[0]) {
    return JSON.stringify([params.contract, params.size, params.price, params.tif, params.reduceOnly === true,
      params.expectedLeverage, params.autoSize, params.stopLoss, params.takeProfit]);
  }
  private assertPreparationFresh(prepared: NonNullable<ReturnType<typeof this.preparedSubmission.getStore>>) {
    const age = Date.now() - prepared.requestedAt;
    if (prepared.generation !== this.preparationGeneration)
      throw new OrderNotSubmittedError('Binance 单次提交准备的账户设置版本变化');
    if (age < 0 || age >= PREPARATION_MAX_AGE_MS)
      throw new OrderNotSubmittedError('Binance 单次提交准备证据已过期');
  }

  private consumePreparationRead(endpoint: string, method = 'GET'): boolean {
    const scope = this.preparationReads?.getStore();
    if (method !== 'GET' || !scope?.permits.delete(endpoint)) return false;
    if (exchangeRateLimiter.isCoolingDown('binance', classifyBinanceEndpoint(endpoint, method)))
      throw new OrderNotSubmittedError(`Binance 提交准备期间接口进入限流冷却：${endpoint}`);
    return true;
  }

  private async readPreparationSnapshot(contract: string, finalReads: readonly string[]) {
    // Pay each existing bucket's full cost before creating any expiring evidence. Waiting
    // for exchangeInfo must not hold the account queue or age an already fetched setting.
    await exchangeRateLimiter.acquire('binance', 'exchangeInfo');
    const groups: ExchangeEndpointGroup[] = [...new Set<ExchangeEndpointGroup>(['account', 'other', 'trading', ...finalReads.map((ep) => classifyBinanceEndpoint(ep, "GET"))])];
    await Promise.all(groups.map(group => exchangeRateLimiter.acquire('binance', group)));
    const requestedAt = Date.now(), configurationRequests: number[] = [];
    const scope = {permits: new Set(['/fapi/v1/exchangeInfo', ACCOUNT_CONFIGURATION_PATH, '/fapi/v1/symbolConfig']),
      deadlineAt: requestedAt + 1200};
    return this.preparationReads.run(scope, async () => {
      // Settle every request, including aborted response bodies, before retrying or returning.
      const [configuration, metadata] = await Promise.allSettled([
        this.getTradingConfiguration(contract, () => configurationRequests.push(Date.now())),
        this.getContractInfo(contract),
      ]);
      const failures = [configuration, metadata].filter(result => result.status === 'rejected');
      const failure = failures.find(result => !(result.reason instanceof PreparationReadTimeoutError)) || failures[0];
      if (failure) throw failure.reason;
      if (configuration.status !== 'fulfilled' || metadata.status !== 'fulfilled' || configurationRequests.length < 2)
        throw new OrderNotSubmittedError('Binance 提交准备缺少完整查询证据');
      return {configuration: configuration.value, metadata: metadata.value, requestedAt};
    });
  }

  async withOrderPreparation<T>(params: Parameters<IExchangeClient['placeOrder']>[0], submit: () => Promise<T>,
    finalReads?: "quant" | "cadence"): Promise<T> {
    if (this.preparedSubmission.getStore() || params.reduceOnly || (params.tif !== 'ioc' && params.tif !== 'gtx') ||
        !(params.price! > 0) || !Number.isInteger(params.expectedLeverage))
      throw new OrderNotSubmittedError('Binance 单次提交准备仅允许有批准杠杆的 IOC/GTX 新仓');
    await this.ensureTimeOffset();
    const generation = this.preparationGeneration;
    const reads = finalReads ? ['/fapi/v1/depth', '/fapi/v2/account'] : [];
    if (finalReads === 'cadence') reads.push('/fapi/v1/premiumIndex');
    let snapshot: Awaited<ReturnType<BinanceClient['readPreparationSnapshot']>>;
    try { snapshot = await this.readPreparationSnapshot(params.contract, reads); }
    catch (error) {
      if (!(error instanceof PreparationReadTimeoutError) || generation !== this.preparationGeneration) throw error;
      // One read-only retry, before any quote or intent. Discard the ENTIRE old snapshot;
      // normal limiter costs are charged again. Never retry submission or extend signal TTL.
      logger.warn({event:'binance_preparation_read_retry',contract:params.contract}, '提交准备只读超时，丢弃整组快照后限流重读一次');
      snapshot = await this.readPreparationSnapshot(params.contract, reads);
    }
    const {configuration, metadata, requestedAt} = snapshot;
    if (!configuration.hedgeMode || configuration.marginType !== 'CROSSED' || configuration.leverage !== params.expectedLeverage)
      throw new OrderNotSubmittedError('Binance 提交准备的模式/实际杠杆与批准值不一致');
    const price = alignContractPrice(params.price!, metadata, params.size > 0 ? 'down' : 'up');
    const amount = await this.normalizeQuantity(params.contract, Math.abs(params.size), {type: 'limit', price}, metadata);
    if (price !== params.price || amount !== Math.abs(params.size) || amount * price > configuration.maxNotionalValue)
      throw new OrderNotSubmittedError('Binance 提交准备不得改变批准数量、限价或突破合约额度');
    const prepared = {key: this.preparationKey(params), contract: params.contract, metadata, amount, price, requestedAt,
      generation, consumed: false, rateReserved: true};
    this.assertPreparationFresh(prepared);
    return this.preparedSubmission.run(prepared, () => finalReads
      ? this.preparationReads.run({ permits: new Set(reads), deadlineAt: requestedAt + PREPARATION_MAX_AGE_MS, final: true }, submit)
      : submit());
  }
  private feeCache: Map<string, { maker: number; taker: number; ts: number }> = new Map();
  // 中文注释：是否使用 WebSocket 行情，以及是否通过 WS 订阅 K 线
  private readonly useWebSocket: boolean;
  private readonly useWsCandles: boolean = (process.env.BINANCE_WS_CANDLES_ENABLED || "false") === "true";
  // 中文注释：WS 降级日志限流（按合约），避免频繁警告刷屏
  private lastWsDowngradeLog: Map<string, number> = new Map();
  private readonly wsDowngradeLogIntervalMs: number = 5000;
  // 中文注释：服务器时间偏移（毫秒），用于签名 timestamp 校准
  private timeOffset: number | null = null;
  private lastTimeOffsetFetch: number = 0;
  private readonly timeOffsetTTL: number = 60_000; // 1 分钟刷新一次
  // 中文注释：持仓缓存与并发抑制
  private positionsCache?: BinancePositionSnapshot;
  private positionsInFlight: Promise<any[]> | null = null;
  private positionsGeneration = 0;
  private positionsReadSequence = 0;
  private positionsLatestOutcome?:
    | BinancePositionSnapshot
    | { seq: number; generation: number; ok: false; error: unknown };

  constructor(
    apiKey: string,
    apiSecret: string,
    useTestnet: boolean,
    useWebSocket = (process.env.BINANCE_USE_WEBSOCKET || "true") !== "false",
  ) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.useWebSocket = useWebSocket;
    // CCXT's public CommonJS entry is loaded only when Binance is selected, not at OKX/Gate startup.
    const { binanceusdm } = createRequire(import.meta.url)("ccxt");
    this.exchange = new binanceusdm({ apiKey, secret: apiSecret, enableRateLimit: true });
    this.exchange.options = { ...(this.exchange.options || {}), defaultType: "future", warnOnFetchOpenOrdersWithoutSymbol: false };
    this.isTestnet = useTestnet;
    installExecutionCostObserver(this, {exchange: "binance", testnet: useTestnet, apiKey});
    if (this.isTestnet) {
      logger.info("使用 Binance USDT-M 测试网公开接口");
    } else {
      logger.info("使用 Binance USDT-M 正式网");
    }
    if (this.useWebSocket) {
      logger.info("使用 WebSocket 获取行情数据");
    } else {
      logger.info("使用 REST API 获取行情数据");
    }
  }

  private getHost(): string {
    return binancePrivateRestBaseUrl(this.isTestnet);
  }

  private invalidatePositionsCache(): void {
    this.positionsGeneration++;
    this.positionsCache = undefined;
    this.positionsInFlight = null;
    this.positionsLatestOutcome = undefined;
  }

  private async limitedCcxt<T>(group: ExchangeEndpointGroup, fn: () => Promise<T>): Promise<T> {
    return exchangeRateLimiter.schedule("binance", group, fn);
  }

  /** Keep the deadline active through the response body, including retry requests. */
  private async fetchText(url: string, init: RequestInit, timeoutMs = 10000): Promise<{res: Response; text: string}> {
    const preparation = (init.method || 'GET') === 'GET' ? this.preparationReads?.getStore() : undefined;
    if (preparation) {
      const remaining = preparation.deadlineAt - Date.now();
      if (remaining <= 0) throw new PreparationReadTimeoutError('Binance 提交准备只读查询超时，旧快照已丢弃');
      timeoutMs = Math.min(timeoutMs, remaining);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...init, redirect: "error", signal: controller.signal });
      const text = await res.text();
      return {res, text};
    } catch (error) {
      if (preparation && controller.signal.aborted)
        throw new PreparationReadTimeoutError('Binance 提交准备只读查询超时，旧快照已丢弃');
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async publicFetch(endpoint: string, params: Record<string, string | number> = {}, retries: number = 2): Promise<any> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) qs.set(k, String(v));
    const requestPath = `${endpoint}?${qs.toString()}`;
    const [primary, ...fallbackHosts] = binancePublicRestBaseUrls(this.isTestnet);
    let url = primary + requestPath;
    const maxRetries = Math.max(0, retries);
    let lastError: any;
    for (let i = 0; i <= maxRetries; i++) {
      try {
        if (!this.consumePreparationRead(endpoint))
          await exchangeRateLimiter.acquire("binance", classifyBinanceEndpoint(endpoint),publicWeight(endpoint,params));
        const evidenceRequestedAt=Date.now();
        const {res, text} = await timedRequest("binance",classifyBinanceEndpoint(endpoint),()=>this.fetchText(url, { headers: { "User-Agent": "nof1.ai/1.0", Connection: "keep-alive" } }));
        recordBinancePublicRead({host:new URL(url).origin,path:endpoint,testnet:this.isTestnet,startedAt:evidenceRequestedAt,
          receivedAt:Date.now(),status:res.status,instrument:params.symbol});
        const isRateLimited = res.status === 429;
        if(isRateLimited||res.status===418)noteExchangeRateLimit(classifyBinanceEndpoint(endpoint), "HTTP "+res.status,"binance",res.headers);
        const contentType = (res.headers.get("Content-Type") || "").toLowerCase();
        const tryParseErrorJson = () => {
          try { return JSON.parse(text); } catch { return null; }
        };
        if (!res.ok) {
          if (this.preparationReads?.getStore()) {

            throw new OrderNotSubmittedError(`Binance 提交准备 GET ${endpoint} failed: HTTP ${res.status}`);
          }
          if (isRateLimited) {
            if (i < maxRetries) {
              const retryAfterHeader = res.headers.get("Retry-After");
              let delayMs = 600 * Math.pow(2, i) + Math.floor(Math.random() * 300);
              if (retryAfterHeader) {
                const ra = parseFloat(retryAfterHeader);
                if (!Number.isNaN(ra) && ra > 0 && ra < 60) delayMs = Math.min(ra * 1000, 5000);
              }
              logger.warn(`命中限流(HTTP ${res.status}), 延迟 ${delayMs}ms 后重试 ${i + 1}/${maxRetries}: GET ${endpoint}`);
              await new Promise(r => setTimeout(r, delayMs));
              continue;
            }
            throw new ExchangeReadUnavailableError(`Binance GET ${endpoint} 暂不可用: HTTP ${res.status}`);
          }
          // 中文注释：5xx 服务端错误可重试（指数退避）；418/403 表示 IP 或访问受限，直接抛错；其它错误解析 code/msg 便于排查
          if (res.status >= 500) {
            if (i < maxRetries) {
              const delay = 500 * Math.pow(2, i) + Math.floor(Math.random() * 300);
              logger.warn(`服务端错误(HTTP ${res.status}), 延迟 ${delay}ms 后重试 ${i + 1}/${maxRetries}: GET ${endpoint}`);
              await new Promise(r => setTimeout(r, delay));
              continue;
            }
            throw new ExchangeReadUnavailableError(`Binance GET ${endpoint} 暂不可用: HTTP ${res.status}`);
          }
          if (res.status === 418 || res.status === 403) {
            throw new Error(`访问受限(HTTP ${res.status}): ${text || "Binance 可能限制了该 IP 或权限"}`);
          }
          if (contentType.includes("application/json")) {
            const j = tryParseErrorJson();
            const code = j?.code;
            const msg = j?.msg || j?.message || text;
            throw new Error(`HTTP ${res.status}${code !== undefined ? ` (code ${code})` : ""}: ${msg}`);
          }
          throw new Error(`HTTP ${res.status}: ${text}`);
        }
        return text ? JSON.parse(text) : {};
      } catch (error: any) {
        if (error instanceof ExchangeReadUnavailableError) throw error;
        if (this.preparationReads?.getStore()) throw error;
        lastError = error;
        const isDnsError = typeof error?.message === "string" && (error.message.includes("ENOTFOUND") || error.message.includes("getaddrinfo"));
        if (isDnsError) {
          const alt = fallbackHosts.shift();
          if (alt) {
            const old = url; url = alt + requestPath;
            logger.warn(`DNS解析失败，切换备用域名: ${old} -> ${url}`);
            continue;
          }
        }
        const causeCode = String(error?.cause?.code || "");
        const msgText = tradingErrorMessage(error, [this.apiKey, this.apiSecret]);
        const isNetworkError = error?.name === "TypeError" || error?.name === "AbortError" || error?.name === "TimeoutError"
          || msgText.includes("fetch failed") || msgText.includes("socket disconnected")
          || ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(causeCode);
        if (isNetworkError && i < maxRetries) {
          const delay = 400 * Math.pow(2, i) + Math.floor(Math.random() * 200);
          logger.warn(`请求失败，网络重试 ${i + 1}/${maxRetries}: GET ${endpoint} - ${error.name || "Error"}: ${msgText}`);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        if (isNetworkError) {
          throw new ExchangeReadUnavailableError(`Binance GET ${endpoint} 请求失败: ${error?.name || "Error"}: ${msgText}${causeCode ? ` (${causeCode})` : ""}`);
        }
        throw error;
      }
    }
    logger.error(`Binance 公共请求失败（${maxRetries}次重试）: GET ${endpoint}`, lastError);
    throw lastError;
  }

  // 中文注释：签名请求（自动时间偏移校准、超时、429 限流退避）
  private async signedFetch(endpoint: string, params: Record<string, string | number | boolean> = {}, method: "GET" | "POST" | "DELETE" = "GET", networkRetries: number = 1, beforeSend?: () => void | Promise<void>): Promise<any> {
    const reduction = endpoint === "/fapi/v1/order" && method === "POST" ? nativeReductionDispatch.getStore() : undefined;
    // A different process may own the next attempt. Verify its own clock
    // before the journal's final protection and version checks.
    if (reduction?.clockRejections) await this.ensureTimeOffset(true,true);
    else await this.ensureTimeOffset();
    const prepared = endpoint === '/fapi/v1/order' && method === 'POST' ? this.preparedSubmission?.getStore() : undefined;
    const send = async (backdateMs = 500) => {
      await checkOrderBeforeSend(beforeSend);
      if (prepared && exchangeRateLimiter.isCoolingDown('binance', 'trading'))
        throw new OrderNotSubmittedError('Binance 提交准备期间下单接口进入限流冷却');
      // Build a fresh signature after all waiting, including retry queues and risk preflight.
      const query = new URLSearchParams({
        timestamp: String(Date.now() + (this.timeOffset ?? 0) - backdateMs),
        recvWindow: "10000",
      });
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) query.set(key, String(value));
      }
      query.set("signature", createHmac("sha256", this.apiSecret).update(query.toString()).digest("hex"));
      const group=classifyBinanceEndpoint(endpoint,method);
      const response=await timedRequest("binance",group,()=>this.fetchText(this.getHost() + endpoint + "?" + query.toString(), {
        method, headers: { "X-MBX-APIKEY": this.apiKey, "User-Agent": "nof1.ai/1.0", Connection: "keep-alive" },
      }));
      if([429,418].includes(response.res.status))noteExchangeRateLimit(group,"HTTP "+response.res.status,"binance",response.res.headers);
      return response;
    };
    try {
      if(prepared?.rateReserved)prepared.rateReserved=false;
      else if (!this.consumePreparationRead(endpoint, method)) await exchangeRateLimiter.acquire("binance", classifyBinanceEndpoint(endpoint, method));
      const {res, text} = await send();
      const isRateLimited = res.status === 429;
      const contentType = (res.headers.get("Content-Type") || "").toLowerCase();
      if (!res.ok) {
        if (method === 'GET' && this.preparationReads?.getStore()) {
          throw new OrderNotSubmittedError(`Binance 提交准备 GET ${endpoint} failed: HTTP ${res.status}`);
        }
        if (isRateLimited && method === "GET") {
          const retryAfterHeader = res.headers.get("Retry-After");
          let delayMs = 800 + Math.floor(Math.random() * 400);
          if (retryAfterHeader) {
            const ra = parseFloat(retryAfterHeader);
            if (!Number.isNaN(ra) && ra > 0 && ra < 60) delayMs = Math.min(ra * 1000, 5000);
          }
          logger.warn(`命中限流(HTTP ${res.status}), 延迟 ${delayMs}ms 后重试: ${method} ${endpoint}`);
          await new Promise(r => setTimeout(r, delayMs));
          // 中文注释：限流后重新发起一次（不做多次重试以保护私有接口）
          await exchangeRateLimiter.acquire("binance", classifyBinanceEndpoint(endpoint, method));
          const {res: res2, text: t2} = await send();
          if (!res2.ok) {
            if (method === "GET" && [429, 500, 502, 503, 504].includes(res2.status))
              throw new ExchangeReadUnavailableError(`Binance GET ${endpoint} 暂不可用: HTTP ${res2.status}`);
            throw new Error(`Binance ${method} ${endpoint} failed: ${res2.status} ${t2}`);
          }
          return this.parseJson(t2);
        }
        // 中文注释：服务端 5xx 错误尝试一次重试；418/403 直接报 IP/权限受限
        if (res.status >= 500 && method === "GET") {
          const delay = 600 + Math.floor(Math.random() * 400);
          logger.warn(`服务端错误(HTTP ${res.status}), 延迟 ${delay}ms 后重试一次: ${method} ${endpoint}`);
          await new Promise(r => setTimeout(r, delay));
          await exchangeRateLimiter.acquire("binance", classifyBinanceEndpoint(endpoint, method));
          const {res: res2, text: t2} = await send();
          if (!res2.ok) {
            if (method === "GET" && [429, 500, 502, 503, 504].includes(res2.status))
              throw new ExchangeReadUnavailableError(`Binance GET ${endpoint} 暂不可用: HTTP ${res2.status}`);
            throw new Error(`Binance ${method} ${endpoint} failed: ${res2.status} ${t2}`);
          }
          return this.parseJson(t2);
        }
        if (res.status === 418 || res.status === 403) {
          throw new Error(`访问受限(HTTP ${res.status}): ${text || "Binance 可能限制了该 IP 或权限"}`);
        }
        // 中文注释：解析 JSON 错误体，识别常见错误码（如 -1021/-1022），进行自愈
        let errorBody: any = null;
        if (contentType.includes("application/json")) {
          try { errorBody = JSON.parse(text); } catch {}
        }
        const code = errorBody?.code;
        const msg = errorBody?.msg || errorBody?.message || text;
        if (code === -1021 || (typeof msg === "string" && msg.toLowerCase().includes("recvwindow") && msg.toLowerCase().includes("timestamp"))) {
          if (reduction) {
            // JSON.parse alone discards duplicate fields. Accept only one
            // unambiguous Binance error envelope for this POST, never an ACK.
            if (res.status===400 && contentType.split(";")[0].trim()==="application/json" &&
                code===-1021 && typeof errorBody.msg==="string" && errorBody.msg.trim() &&
                text.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length===2 &&
                Object.keys(errorBody).every(key=>key==="code" || key==="msg")) {
              this.timeOffset=null;
              recordExecutionClock(this,null);
              throw new ReductionClockRejection({...params},()=>this.ensureTimeOffset(true,true));
            }
            throw new Error("Binance 减仓时间异常，缺少明确拒单凭据");
          }
          if (prepared) {
            this.timeOffset = null;
            recordExecutionClock(this, null);
            if (code === -1021) throw new OrderNotSubmittedError('Binance 拒绝单次提交时间戳（-1021），本次不会重发');
            throw new Error('Binance 单次提交返回时间异常，需核对订单状态');
          }
          // 中文注释：时间偏移问题，强制刷新时间偏移后重试一次
          await this.ensureTimeOffset(true);
          await exchangeRateLimiter.acquire("binance", classifyBinanceEndpoint(endpoint, method));
          const {res: res2, text: t2} = await send(1000);
          if (!res2.ok) {
            throw new Error(`Binance ${method} ${endpoint} failed after time sync: ${res2.status} ${t2}`);
          }
          return this.parseJson(t2);
        }
        if (code === -1022) {
          throw new Error(`签名校验失败(code -1022): 请检查 API Secret/签名参数。${msg}`);
        }
        if (code === -2015) {
          throw new Error(`API 权限错误(code -2015): API Key、IP 白名单或权限不足。${msg}`);
        }
        throw new Error(`Binance ${method} ${endpoint} failed: ${res.status}${code !== undefined ? ` (code ${code})` : ""} ${msg}`);
      }
      return this.parseJson(text);
    } catch (error: any) {
      if (error instanceof OrderNotSubmittedError) throw error;
      if (error instanceof ExchangeReadUnavailableError) throw error;
      if (method === 'GET' && this.preparationReads?.getStore()) throw error;
      const causeCode = String(error?.cause?.code || "");
      const message = tradingErrorMessage(error,[this.apiKey,this.apiSecret]);
      const isTransientNetworkError = error?.name === "AbortError" || error?.name === "TimeoutError"
        || message.includes("fetch failed")
        || ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(causeCode);
      if (method === "GET" && networkRetries > 0 && isTransientNetworkError) {
        const delayMs = 800 + Math.floor(Math.random() * 400);
        logger.warn(`Binance 私有请求网络异常，${delayMs}ms 后重试: ${method} ${endpoint} (${causeCode || message})`);
        await new Promise(r => setTimeout(r, delayMs));
        await this.ensureTimeOffset(true);
        return this.signedFetch(endpoint, params, method, networkRetries - 1, beforeSend);
      }
      if (isTransientNetworkError) {
        const detail = `Binance ${method} ${endpoint} 请求失败: ${error?.name || "Error"}: ${message}${causeCode ? ` (${causeCode})` : ""}`;
        // A failed read may recover after reconciliation; a failed write has an unknown outcome.
        if (method === "GET") throw new ExchangeReadUnavailableError(detail);
        throw new Error(detail);
      }
      throw error;
    }
  }

  // 中文注释：时间偏移校准（TTL 内复用）
  private async ensureTimeOffset(force: boolean = false, strict = false): Promise<void> {
    const now = Date.now();
    if (!force && this.timeOffset !== null && (now - this.lastTimeOffsetFetch) < this.timeOffsetTTL) return;
    try {
      const host = this.getHost();
      await exchangeRateLimiter.acquire("binance", "other");
      const evidenceRequestedAt=Date.now();
      const {res,text} = await this.fetchText(`${host}/fapi/v1/time`, { headers: { "User-Agent": "nof1.ai/1.0", Connection: "keep-alive" } }, 15000);
      const data = JSON.parse(text);
      const serverTime = Number(data.serverTime || 0);
      if (strict && (!res.ok || !Number.isSafeInteger(data.serverTime) || serverTime<=0))
        throw new Error("Binance 减仓校时未确认");
      if (Number.isFinite(serverTime) && serverTime > 0) {
        // Anchor to receipt time: queue/network delay must not make signed timestamps run ahead.
        const receivedAt = Date.now();
        recordExecutionClock(this,{host,testnet:this.isTestnet,requestedAt:evidenceRequestedAt,receivedAt,serverTime});
        this.timeOffset = serverTime - receivedAt;
        this.lastTimeOffsetFetch = receivedAt;
      } else {
        recordExecutionClock(this,null);
        this.timeOffset = 0;
      }
    } catch (e) {
      recordExecutionClock(this,null);
      if (strict) { this.timeOffset=null; throw new OrderNotSubmittedError(e); }
      // 中文注释：失败时使用保守负偏移，避免本机时间略快导致 Binance -1021。
      logger.warn(`服务器时间校准失败，使用保守时间偏移: ${String((e as any)?.message || e)}`);
      this.timeOffset = -2000;
      this.lastTimeOffsetFetch = now;
    }
  }

  // 中文注释：安全解析 JSON（空文本返回空对象，解析失败返回空对象）
  private parseJson(text: string): any {
    try {
      if (!text) return {};
      return parseBinanceSignedJson(text);
    } catch {
      return {};
    }
  }

  private toBinanceSymbol(contract: string): string {
    return contract.replace("_USDT", "USDT");
  }

  private toGateContract(symbol: string): string {
    const base = symbol.replace(/USDT$/, "");
    return `${base}_USDT`;
  }

  /** Account settings are read from the exchange, including when the symbol has no position. */
  async getTradingConfiguration(contract: string, onReadStarted?:()=>void) {
    return this.readTradingConfiguration(contract,false,onReadStarted);
  }

  private async readTradingConfiguration(contract: string, allowUnsetLeverage = false, onReadStarted?:()=>void) {
    const symbol = this.toBinanceSymbol(contract);
    const reads = [
      this.signedFetch(ACCOUNT_CONFIGURATION_PATH,{},"GET",1,onReadStarted),
      this.signedFetch("/fapi/v1/symbolConfig", { symbol },"GET",1,onReadStarted),
    ];
    if (this.preparationReads?.getStore()) {
      const settled = await Promise.allSettled(reads);
      const failures = settled.filter(result => result.status === 'rejected');
      const failure = failures.find(result => !(result.reason instanceof PreparationReadTimeoutError)) || failures[0];
      if (failure) throw failure.reason;
    }
    const [mode, rows] = await Promise.all(reads);
    const config = Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined;
    if (typeof mode?.dualSidePosition !== "boolean" || config?.symbol !== symbol ||
        !["CROSSED", "ISOLATED"].includes(config.marginType) ||
        !Number.isInteger(config.leverage) || config.leverage < (allowUnsetLeverage ? 0 : 1) || config.leverage > 125 ||
        !["number", "string"].includes(typeof config.maxNotionalValue) ||
        !Number.isFinite(Number(config.maxNotionalValue)) || Number(config.maxNotionalValue) <= 0)
      throw new Error(`Binance 合约交易配置不可核验：持仓模式、保证金模式、杠杆或名义金额无效 (${symbol}, leverage=${String(config?.leverage)})`);
    return { hedgeMode: mode.dualSidePosition as boolean, marginType: config.marginType as "CROSSED" | "ISOLATED",
      leverage: config.leverage as number, maxNotionalValue: Number(config.maxNotionalValue) };
  }

  private ensureModes(contract: string, allowUnsetLeverage = false) {
    this.preparationGeneration++;
    // The hedge setting is account-wide; margin type belongs to each symbol. Never cache success forever.
    const task = this.modeSetupTail.then(async () => {
      let config = await this.readTradingConfiguration(contract, allowUnsetLeverage);
      if (!config.hedgeMode) {
        try { await this.signedFetch("/fapi/v1/positionSide/dual", { dualSidePosition: "true" }, "POST"); }
        catch (error) { logger.warn(`Binance 持仓模式设置未确认，将查询实际状态: ${String(error)}`); }
        config = await this.readTradingConfiguration(contract, allowUnsetLeverage);
        if (!config.hedgeMode) throw new Error("Binance 未确认双向持仓模式，禁止新增风险");
      }
      if (config.marginType !== "CROSSED") {
        try { await this.signedFetch("/fapi/v1/marginType", { symbol: this.toBinanceSymbol(contract), marginType: "CROSSED" }, "POST"); }
        catch (error) { logger.warn(`Binance ${contract} 保证金模式设置未确认，将查询实际状态: ${String(error)}`); }
        const marginDelays = this.isTestnet ? [0, 300, 600, 1200] : [0];
        for (const delay of marginDelays) {
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          config = await this.readTradingConfiguration(contract, allowUnsetLeverage);
          if (config.marginType === "CROSSED") break;
        }
      }
      if (!config.hedgeMode || config.marginType !== "CROSSED") throw new Error("Binance 未确认该合约双向全仓模式，禁止新增风险");
      return config;
    });
    this.modeSetupTail = task.catch(() => {});
    return task;
  }

  private async normalizeQuantity(contract: string, qty: number, order: {type:"limit"|"market";price?:number;reduceOnly?:boolean}, metadata?: any): Promise<number> {
    const info=metadata ?? await this.getContractInfo(contract),rules=readContractQuantityRules(info,order.type);
    const normalized=normalizeBinanceOrderQuantity({quantity:qty,stepSize:rules.step,minQty:rules.min,maxQty:rules.max});
    if(normalized<rules.min)throw new Error(`下单数量低于最小值: ${normalized} < ${rules.min}`);
    if(!order.reduceOnly){
      const minimum=contractNumber(info.minNotional);
      if(!Number.isFinite(minimum)||minimum<0)throw new Error("Binance 最小名义金额不可核验");
      let price=order.price;
      if(order.type==="market"&&minimum>0){
        const symbol=this.toBinanceSymbol(contract),mark=await this.publicFetch("/fapi/v1/premiumIndex",{symbol},0);
        price=contractNumber(mark?.markPrice);const time=contractNumber(mark?.time),now=Date.now();
        if(mark?.symbol!==symbol||!Number.isSafeInteger(time)||time>now+2000||now-time>15000||!Number.isFinite(price)||price<=0)
          throw new Error("Binance 市价最小名义金额缺少新鲜的合约标记价格");
      }
      if(minimum>0&&!meetsMinimumNotional(normalized,price!,minimum))throw new Error("Binance 下单名义金额低于最小值；不能自动增量突破预算");
    }
    return normalized;
  }

  async getFuturesMarkPrice(contract: string) {
    const began=Date.now();
    const row=await this.publicFetch("/fapi/v1/premiumIndex",{symbol:this.toBinanceSymbol(contract)},0);
    return parseMarkPrice("binance",this.isTestnet?"testnet":"live",contract,row,began);
  }

  async getFuturesTicker(contract: string, retries: number = 2): Promise<any> {
    const symbol = this.toBinanceSymbol(contract);
    // 中文注释：优先使用 WebSocket，失败时降级到 REST
    if (this.useWebSocket) {
      try {
        const wsClient = getBinanceWebSocketClient();
        if (!wsClient.isWebSocketConnected()) {
          if (typeof (wsClient as any).isWebSocketDisabled === "function" && wsClient.isWebSocketDisabled()) {
            const last = this.lastWsDowngradeLog.get(contract) || 0;
            const now = Date.now();
            if (now - last > this.wsDowngradeLogIntervalMs) {
              logger.warn(`WS 处于禁用冷却期，跳过连接，直接使用 REST: ${contract}`);
              this.lastWsDowngradeLog.set(contract, now);
            }
            throw new Error("WS 暂时禁用");
          }
          await wsClient.connect();
        }
        // 取 ticker 与 markPrice 两路缓存，提高精度
        const ticker = wsClient.getCachedTicker(symbol);
        const mark = wsClient.getCachedMarkPrice(symbol);
        if (!ticker || !mark) {
          await wsClient.subscribe("ticker", symbol);
          await wsClient.subscribe("markPrice", symbol);
        }
        const t = ticker || await wsClient.waitForTicker(symbol, 3000);
        const m = mark || wsClient.getCachedMarkPrice(symbol);
        if (t) {
          const last = t.c || t.lastPrice || t.prevClosePrice || 0;
          const markPrice = (m?.p) || last;
          // 中文注释：markPrice 事件中的 i 才是指数价，缺失时必须让上层阻断可信参考价。
          const indexPrice = m?.i;
          const bt = (t.b && t.a)
            ? { bidPrice: t.b, askPrice: t.a }
            : await this.publicFetch("/fapi/v1/ticker/bookTicker", { symbol }, retries).catch(() => null);
          return {
            contract,
            last: String(last || 0),
            bid: bt?.bidPrice != null ? String(bt.bidPrice) : undefined,
            ask: bt?.askPrice != null ? String(bt.askPrice) : undefined,
            markPrice: String(markPrice || 0),
            indexPrice: String(indexPrice || 0),
            high24h: String(t.h || t.highPrice || 0),
            low24h: String(t.l || t.lowPrice || 0),
            volume24h: String(t.v || t.volume || 0),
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
    const [pi, t, bt] = await Promise.all([
      this.publicFetch("/fapi/v1/premiumIndex", { symbol }, retries),
      this.publicFetch("/fapi/v1/ticker/24hr", { symbol }, retries),
      this.publicFetch("/fapi/v1/ticker/bookTicker", { symbol }, retries).catch(() => null),
    ]);
    const last = t.lastPrice || t.prevClosePrice || t.close || 0;
    const markPrice = pi.markPrice || last;
    // 中文注释：premiumIndex 缺少 indexPrice 时不能用 markPrice 冒充底层参考价。
    const indexPrice = pi.indexPrice;
    return {
      contract,
      last: String(last || 0),
      bid: bt?.bidPrice != null ? String(bt.bidPrice) : undefined,
      ask: bt?.askPrice != null ? String(bt.askPrice) : undefined,
      markPrice: String(markPrice || 0),
      indexPrice: String(indexPrice || 0),
      fundingRate: String(pi.lastFundingRate || 0),
      high24h: String(t.highPrice || 0),
      low24h: String(t.lowPrice || 0),
      volume24h: String(t.volume || 0),
      quoteVolume24h: String(t.quoteVolume || 0),
      changePercent24h: String(t.priceChangePercent || 0),
    };
  }

  async getFuturesCandles(contract: string, interval: string = "5m", limit: number = 100, retries: number = 2, range?: { startTime?: number; endTime?: number }): Promise<any[]> {
    const symbol = this.toBinanceSymbol(contract);
    const norm = interval.toLowerCase();
    const duration = candleDurationMs(interval);
    // The stream only accumulates candles observed since subscription.
    if (!range?.startTime && !range?.endTime && this.useWebSocket && this.useWsCandles &&
        duration && Number.isInteger(limit) && limit > 0 && limit <= 300) {
      const wsClient = getBinanceWebSocketClient();
      const wsDisabled =
        typeof (wsClient as any).isWebSocketDisabled === "function" &&
        wsClient.isWebSocketDisabled();
      if (!wsDisabled) {
        try {
          let wsCandles = wsClient.getCachedCandles(symbol, norm);
          if (!wsCandles || wsCandles.length === 0) {
            await wsClient.subscribe(`kline_${norm}`, symbol);
            wsCandles = await wsClient.waitForCandles(symbol, norm, 3000);
          }
          if (wsCandles && wsCandles.length >= limit) {
            const rows = [...wsCandles].sort((a, b) => Number(a[0]) - Number(b[0])).slice(-limit);
            const currentOpen = Math.floor(Date.now() / duration) * duration;
            const firstOpen = currentOpen - (limit - 1) * duration;
            const complete = rows.every((row, index) =>
              Number(row[0]) === firstOpen + index * duration && (index === limit - 1 || row[7] === true)
            );
            if (complete) {
              return rows.map(row => ({
                t: Number(row[0]) / 1000,
                o: String(row[1]),
                h: String(row[2]),
                l: String(row[3]),
                c: String(row[4]),
                v: String(row[5]),
                sum: String(row[6] ?? 0),
                confirm: row[7],
                ...(row[8] !== undefined && row[8] !== null ? { tbv: String(row[8]) } : {}),
              }));
            }
          }
        } catch (wsErr) {
          const logKey = `${contract}:${norm}`;
          const last = this.lastWsDowngradeLog.get(logKey) || 0;
          const now = Date.now();
          if (now - last > this.wsDowngradeLogIntervalMs) {
            logger.warn(`WebSocket 获取 ${contract} ${interval} K线失败，降级到 REST API:`, wsErr as any);
            this.lastWsDowngradeLog.set(logKey, now);
          } else {
            logger.debug(`WS 获取 ${contract} ${interval} K线失败，使用 REST`);
          }
        }
      }
    }
    const params: Record<string, any> = { symbol, interval, limit: Math.min(limit, 1500) };
    if (Number.isFinite(range?.startTime)) params.startTime = Math.floor(Number(range?.startTime));
    if (Number.isFinite(range?.endTime)) params.endTime = Math.floor(Number(range?.endTime));
    const endpoint = "/fapi/v1/klines";
    const requestedAt = Date.now();
    let data = await this.publicFetch(endpoint, params, retries);
    if (duration && params.startTime === undefined && params.endTime === undefined &&
        Array.isArray(data) && data.length < params.limit && !this.preparationReads?.getStore()) {
      try {
        // Pin the rolling retry to the original request, keeping its forming candle.
        const bounded = await this.publicFetch(endpoint, { ...params, endTime: requestedAt }, 0);
        const firstOpen = (Math.floor(requestedAt / duration) - params.limit + 1) * duration;
        if (Array.isArray(bounded) && bounded.length === params.limit &&
            bounded.every((row, index) => Number(row?.[0]) === firstOpen + index * duration)) {
          data = bounded;
        }
      } catch (error) {
        logger.debug(`Binance 滚动 K 线补读失败 ${contract} ${interval}`, error);
      }
    }
    return (data || []).map((c: any) => ({
      t: Math.floor((c[0] as number) / 1000),
      o: String(c[1]),
      h: String(c[2]),
      l: String(c[3]),
      c: String(c[4]),
      v: String(c[5]),
      sum: String(c[7]),
      ...(c[9] !== undefined && c[9] !== null ? { tbv: String(c[9]) } : {}),
    }));
  }

  private dashboardBalance(account: any) {
    const usdt = Array.isArray(account.assets)
      ? account.assets.find((asset: any) => asset?.asset === "USDT")?.walletBalance
      : undefined;
    return {
      walletBalanceUsdt: typeof usdt === "string" && usdt.trim() && Number.isFinite(Number(usdt)) ? Number(usdt) : null,
      equityCurrency: account.multiAssetsMargin === true ? "USD" : account.multiAssetsMargin === false ? "USDT" : null,
    };
  }

  private nativeUsdtRisk(account: any): BinanceUsdtRiskAccount | undefined {
    if (!binanceUsdtRiskEnabled() || account.multiAssetsMargin !== true) return undefined;
    try {
      return { ...readBinanceNativeUsdt(account.assets), observedAt: Date.now(),
        flat: Array.isArray(account.positions) && account.positions.every((position: any) =>
          typeof position?.positionAmt === "string" && position.positionAmt.trim() !== "" && Number(position.positionAmt) === 0),
        scope: `${this.isTestnet ? "testnet" : "mainnet"}:${createHash("sha256").update(this.apiKey).digest("hex")}`,
        readIncome: (startTime, endTime) => this.signedFetch("/fapi/v1/income", { startTime, endTime, limit: 1000 }) };
    } catch {
      // Preserve the exchange equity snapshot for the independent hard stop.
      return undefined;
    }
  }

  private futuresAccountSnapshot(acc: any) {
    if (!acc || typeof acc !== "object" || Array.isArray(acc)) {
      throw new Error("Binance 账户响应格式异常");
    }
    const totalNum = exchangeDecimal(acc.totalWalletBalance, "Binance 账户总钱包余额");
    const unrealisedNum = exchangeDecimal(acc.totalUnrealizedProfit, "Binance 账户未实现盈亏");
    const positionMarginNum = optionalExchangeDecimal(acc.totalPositionInitialMargin, "Binance 账户持仓保证金", { nonNegative: true }) ?? 0;
    const orderMarginNum = optionalExchangeDecimal(acc.totalOpenOrderInitialMargin, "Binance 账户挂单保证金", { nonNegative: true }) ?? 0;
    const marginBalanceNum = optionalExchangeDecimal(acc.totalMarginBalance, "Binance 账户保证金权益");
    if (marginBalanceNum !== undefined && marginBalanceNum <= 0 && totalNum + unrealisedNum > 0) {
      throw new Error("Binance 账户保证金权益与钱包余额不一致，禁止回退伪造正权益");
    }
    let availableNum: number;
    try { availableNum = exchangeDecimal(acc.availableBalance, "Binance 账户可用余额"); }
    catch (error) {
      if (!Number.isFinite(totalNum + unrealisedNum)) throw error;
      throw new UnavailableMarginError("Binance 账户可用余额不可核验", totalNum, unrealisedNum);
    }
    return {
      currency: "USDT",
      total: String(totalNum),
      available: String(availableNum),
      positionMargin: String(positionMarginNum),
      orderMargin: String(orderMarginNum),
      unrealisedPnl: String(unrealisedNum),
      dashboardBalance: this.dashboardBalance(acc),
      binanceUsdtRisk: this.nativeUsdtRisk(acc),
    };
  }

  async getFuturesAccount(retries: number = 2): Promise<any> {
    if (this.isTestnet || this.preparationReads?.getStore()?.final) {
      const acc = await this.signedFetch("/fapi/v2/account");
      return this.futuresAccountSnapshot(acc);
    }
    let lastError: any;
    for (let i = 0; i <= retries; i++) {
      try {
        const acc = await this.limitedCcxt<any>("account", () => this.exchange.fapiPrivateV2GetAccount());
        return this.futuresAccountSnapshot(acc);
      } catch (e) {
        if (e instanceof UnavailableMarginError) throw e;
        lastError = e;
        if (i < retries) await new Promise(r => setTimeout(r, 300 * (i + 1)));
      }
    }
    throw binanceCcxtReadFailure(lastError, "账户查询", [this.apiKey, this.apiSecret]);
  }

  private async readPositionRisk(retries: number): Promise<unknown> {
    if (this.isTestnet) return this.signedFetch("/fapi/v2/positionRisk");
    let lastError: unknown;
    for (let i = 0; i <= retries; i++) {
      try { return await this.limitedCcxt("account", () => this.exchange.fapiPrivateV2GetPositionRisk()); }
      catch (error) {
        lastError = error;
        if (i < retries) await new Promise(resolve => setTimeout(resolve, 300 * (i + 1)));
      }
    }
    logger.error(`获取持仓失败（${retries}次重试）:`, lastError);
    throw binanceCcxtReadFailure(lastError, "持仓查询", [this.apiKey, this.apiSecret]);
  }

  async getPositions(retries: number = 2, options?: { forceRefresh?: boolean }): Promise<ExchangePosition[]> {
    const current = (snapshot: BinancePositionSnapshot) => {
      const age = Date.now() - snapshot.ts;
      return snapshot === this.positionsCache && snapshot === this.positionsLatestOutcome &&
        snapshot.generation === (this.positionsGeneration ?? 0) && snapshot.seq === this.positionsReadSequence &&
        age >= 0 && age < 1500;
    };
    const forceRefresh = options?.forceRefresh === true;
    const cached = this.positionsCache;
    if (!forceRefresh && cached && current(cached)) {
      // Let invalidations queued on either side of this call run before the final delivery check.
      await new Promise<void>(resolve => queueMicrotask(resolve));
      if (!current(cached)) throw new PositionSnapshotInvalidatedError("Binance 缓存持仓在返回前已失效或过期");
      return cached.data;
    }
    const generation = this.positionsGeneration ?? 0;
    // A write or another refresh can invalidate the result between promise resolution
    // and delivery to the original caller or a coalesced reader.
    const deliver = async (pending: Promise<any[]>) => {
      let data: any[];
      try {
        data = await pending;
      } catch (error) {
        // This error carries usable reduction evidence; invalidate it like a successful read.
        if (error instanceof UnsupportedBinanceExposure) {
          const latest = this.positionsLatestOutcome;
          if (!latest || latest.ok || latest.error !== error || latest.seq !== this.positionsReadSequence ||
              generation !== this.positionsGeneration)
            throw new PositionSnapshotInvalidatedError("Binance 混合持仓快照在返回前已失效");
        }
        throw error;
      }
      const cache = this.positionsCache;
      if (generation !== (this.positionsGeneration ?? 0) || !cache || cache.data !== data || !current(cache)) {
        const readSuperseded = generation === (this.positionsGeneration ?? 0) &&
          this.positionsReadSequence > (cache?.seq ?? 0) &&
          (this.positionsInFlight !== null ||
            (this.positionsLatestOutcome?.ok === true &&
              this.positionsLatestOutcome.generation === generation &&
              this.positionsLatestOutcome.seq === this.positionsReadSequence));
        throw new PositionSnapshotInvalidatedError(
          "Binance 持仓快照在返回前已失效或过期，需重新核验持仓",
          readSuperseded ? "read_superseded" : "write_or_stale",
        );
      }
      return data;
    };
    if (!forceRefresh && this.positionsInFlight) return deliver(this.positionsInFlight);
    const sequence = (this.positionsReadSequence = (this.positionsReadSequence ?? 0) + 1);
    this.positionsCache = undefined;
    const task = (async () => {
      let list: any[];
      try {
        const risks = await this.readPositionRisk(retries);
        if (generation !== (this.positionsGeneration ?? 0))
          throw new PositionSnapshotInvalidatedError("Binance 持仓查询期间发生下单，旧快照已失效，需重新核验持仓");
        if (!Array.isArray(risks)) throw new Error("Binance 持仓响应格式异常，不能当作空仓");
        const validatedRisks: Array<{ raw: any; symbol: string; signed: number }> = [];
        for (const position of risks) {
          if (!position || typeof position !== "object" || Array.isArray(position))
            throw new Error("Binance 持仓快照包含无效记录，不能当作空仓");
          const symbol = position.symbol;
          if (
            typeof symbol !== "string" ||
            /[a-z]/.test(symbol) ||
            !BINANCE_SYMBOL_PATTERN.test(symbol) ||
            (symbol.endsWith("USDT") && symbol.length <= 4)
          )
            throw new Error("Binance 持仓合约无效，不能当作空仓");
          const signed = exchangeDecimal(position.positionAmt, "Binance 持仓数量");
          if (position.positionSide !== undefined) {
            if (typeof position.positionSide !== "string" || !BINANCE_POSITION_SIDES.has(position.positionSide))
              throw new Error("Binance 持仓方向无效，不能当作空仓");
          }
          // A demo close-all child once sold more than the LONG position. Never
          // reinterpret the anomalous negative LONG as a valid SHORT (or vice versa).
          if ((position.positionSide === "LONG" && signed < 0) || (position.positionSide === "SHORT" && signed > 0))
            throw new Error("Binance 双向持仓方向与数量符号不一致，停止自动对账并核对原生保护成交");
          optionalExchangeDecimal(position.leverage, "Binance 持仓杠杆", { nonNegative: true });
          optionalExchangeDecimal(position.entryPrice, "Binance 持仓开仓均价");
          optionalExchangeDecimal(position.markPrice, "Binance 持仓标记价格");
          optionalExchangeDecimal(position.liquidationPrice, "Binance 持仓强平价格");
          optionalExchangeDecimal(position.unRealizedProfit, "Binance 持仓未实现盈亏");
          optionalExchangeDecimal(position.positionInitialMargin, "Binance 持仓保证金");
          validatedRisks.push({ raw: position, symbol, signed });
        }
        // 中文注释：持仓查询必须返回交易所所有非零仓位，不能受交易白名单影响；
        // 白名单只限制新开仓候选，风控/对账必须能看到已存在仓位。
        const catalog = exchangeInfoCache.get(this.isTestnet);
        const metadata = (contract: string) => {
          if (this.rejectedContracts?.has(contract)) return { invalid: true };
          if (!catalog || catalog.expiresAt <= Date.now()) return undefined;
          if (!catalog.read.value.symbols.some((row: any) => row?.symbol === this.toBinanceSymbol(contract))) return undefined;
          try { return verifiedBinanceSpec(catalog.read.value, contract); }
          catch { return { invalid: true }; }
        };
        list = validatedRisks
          .filter(({ symbol, signed }) => symbol.endsWith("USDT") && signed !== 0)
          .map(({ raw: p, symbol, signed }) => ({
            contract: this.toGateContract(symbol),
            exposure: positionExposure("binance", signed, p, metadata(this.toGateContract(symbol))),
            size: String(signed),
            positionSide: p.positionSide,
            leverage: String(p.leverage || "1"),
            entryPrice: String(p.entryPrice || "0"),
            markPrice: p.markPrice == null || p.markPrice === "" ? undefined : String(p.markPrice),
            liqPrice: String(p.liquidationPrice || "0"),
            unrealisedPnl: String(p.unRealizedProfit || "0"),
            margin: String(p.positionInitialMargin || "0"),
          }));
        const unsupported = validatedRisks
          .filter(({ symbol, signed }) => signed !== 0 && !symbol.endsWith("USDT"))
          .map(({ symbol }) => symbol);
        if (unsupported.length) {
          if (sequence !== this.positionsReadSequence)
            throw new PositionSnapshotInvalidatedError("Binance 混合持仓查询已被更新请求取代");
          throw new UnsupportedBinanceExposure(list, unsupported);
        }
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

      if (sequence < (this.positionsReadSequence ?? 0)) {
        const latest = this.positionsLatestOutcome;
        if (latest && latest.seq > sequence) {
          if (!latest.ok) {
            if (latest.error instanceof ExchangeReadUnavailableError) {
              throw new ExchangeReadUnavailableError(`Binance 更新的持仓查询不可用，旧快照已作废: ${latest.error.message}`);
            }
            const reason = latest.error instanceof Error ? latest.error.message : String(latest.error);
            throw new Error(`Binance 更新的持仓快照校验失败，旧快照已失效不可用: ${reason}`);
          }
          if (!forceRefresh && latest.seq === this.positionsReadSequence && latest.generation === generation &&
              current(latest)) return latest.data;
        }
        const readSuperseded = generation === (this.positionsGeneration ?? 0);
        throw new PositionSnapshotInvalidatedError(
          "Binance 并发持仓查询已被取代或过期，需重新核验持仓",
          readSuperseded ? "read_superseded" : "write_or_stale",
        );
      }

      const ts = Date.now();
      this.positionsCache = { seq: sequence, generation, ok: true, data: list, ts };
      this.positionsLatestOutcome = this.positionsCache;
      return list;
    })();
    this.positionsInFlight = task;
    try { return await deliver(task); }
    finally { if (this.positionsInFlight === task) this.positionsInFlight = null; }
  }

  async placeOrder(params: { contract: string; size: number; price?: number; tif?: string; reduceOnly?: boolean; autoSize?: string; stopLoss?: number; takeProfit?: number; clientOrderId?: string; expectedLeverage?: number; beforeSend?: () => void | Promise<void> }): Promise<any> {
    if (params.size === 0 || !Number.isFinite(params.size)) throw new OrderNotSubmittedError(`Invalid order size: ${params.size}`);
    const symbol = this.toBinanceSymbol(params.contract);
    const side = params.size > 0 ? "buy" : "sell";
    const rawAmount = Math.abs(params.size);
    const type = params.price && params.price > 0 ? "limit" : "market";
    if(params.price!==undefined&&(!Number.isFinite(params.price)||params.price<0))throw new OrderNotSubmittedError("Invalid order price");
    // 中文注释：数量规范化，确保不超过 maxQty 且满足步长/最小值
    let amount: number;
    let price = params.price;
    const prepared=this.preparedSubmission?.getStore();
    try {
      if(prepared) {
        this.assertPreparationFresh(prepared);
        if(prepared.consumed||prepared.key!==this.preparationKey(params))throw new OrderNotSubmittedError('Binance 单次提交准备已消费或订单变化');
        prepared.consumed=true;amount=prepared.amount;price=prepared.price;
      } else {
        const metadata = type === "limit" ? await this.getContractInfo(params.contract) : undefined;
        if (type === "limit") price = alignContractPrice(price!, metadata, side === "buy" ? "down" : "up");
        amount = await this.normalizeQuantity(params.contract, rawAmount, {type,price,reduceOnly:params.reduceOnly}, metadata);
        // Closing must not switch account/margin modes or depend on entry configuration queries.
        if (!params.reduceOnly) {
          const config = await this.ensureModes(params.contract);
          if (params.expectedLeverage !== undefined && config.leverage !== params.expectedLeverage)
            throw new Error("Binance 提交前实际杠杆与批准杠杆不一致，禁止下单");
        }
      }
    } catch (error) { throw new OrderNotSubmittedError(error); }
    const signedAmount = params.size > 0 ? amount : -amount;
    const orderParams: any = {};
    // 双向持仓通过 side + positionSide 减仓，主网和测试网均不得传 reduceOnly。
    if (type === "limit") {
      const tif = (params.tif || "GTC").toUpperCase();
      if (["GTC", "IOC", "FOK", "GTX"].includes(tif)) orderParams.timeInForce = tif;
    }
    const positionSide = (() => {
      const isBuy = params.size > 0;
      return isBuy ? (params.reduceOnly ? "SHORT" : "LONG") : (params.reduceOnly ? "LONG" : "SHORT");
    })();
    // Use identical wire prices on both networks; do not let CCXT round again.
    const payload: Record<string, string | number | boolean> = { symbol, side: side.toUpperCase(), type: type.toUpperCase(), quantity: amount, positionSide };
    if (type === "limit") payload.price = formatOrderDecimal(price!);
    if (orderParams.timeInForce) payload.timeInForce = orderParams.timeInForce;
    if (params.clientOrderId) payload.newClientOrderId = params.clientOrderId;
    // IOC/FOK/GTX and market RESULT responses retain final execution evidence if order history lags.
    if (type === 'market' || ['IOC', 'FOK', 'GTX'].includes(String(orderParams.timeInForce))) payload.newOrderRespType = 'RESULT';
    // Both networks use hedge-mode side + positionSide; reduceOnly is not accepted in this mode.
    this.invalidatePositionsCache();
    try {
      const beforeSend=prepared?async()=>{
        this.assertPreparationFresh(prepared);
        await params.beforeSend?.();
        this.assertPreparationFresh(prepared);
      }:params.beforeSend;
      const res = await this.signedFetch("/fapi/v1/order", payload, "POST", 1, beforeSend);
      // Minimal ACKs remain unresolved; never manufacture a terminal status or filled quantity.
      const hasReceipt = res.status !== undefined && res.origQty !== undefined && res.executedQty !== undefined;
      let submissionReceipt;
      if (hasReceipt) {
        if (res.symbol !== symbol || res.side !== side.toUpperCase() || res.positionSide !== positionSide ||
            (params.clientOrderId && res.clientOrderId !== params.clientOrderId) ||
            exchangeDecimal(res.origQty, 'Binance 提交数量') !== amount)
          throw new Error('Binance 提交回执与请求不一致');
        const receipt = this.normalizeOrderReceipt(res);
        // Keep the exchange order ID even when the response cannot prove a fill price.
        if (Number(receipt.filled) === 0 || Number(receipt.fill_price) > 0) submissionReceipt = receipt;
      }
      return { id: exchangeIdentifier(res.orderId), contract: params.contract, size: signedAmount, price: price || 0,
        status: submissionReceipt?.status ?? 'open', ...(submissionReceipt ? {submissionReceipt} : {}) };
    } catch (e: any) {
      const msg = String(e?.message || e || "");
      if (orderParams.timeInForce === "GTX" && /^Binance POST \/fapi\/v1\/order failed: 400 \(code -5022\)/.test(msg)) {
        throw new OrderNotSubmittedError(`Binance Post-Only(GTX) 限价单触发立即吃单被交易所拒绝 (-5022)，未成交: ${msg}`);
      }
      if (msg.includes("-4005") || msg.toLowerCase().includes("quantity greater than max quantity")) {
        const info = await this.getContractInfo(params.contract);
        throw new Error(`数量超过最大限制：maxQty=${info.orderSizeMax} 张（步长 ${info.lotSize}）。请降低开仓金额或杠杆。`);
      }
      throw e;
    } finally {
      // A lost acknowledgement may follow a fill; never reuse a pre-order snapshot.
      this.invalidatePositionsCache();
    }
  }

  async getOrder(orderId: string, contract?: string): Promise<any> {
    if (!contract) {
      const open = await this.getOpenOrders();
      const found = open.find(o => o.id === orderId);
      if (found) return found;
      throw new Error("Order not found");
    }
    return this.readExactOrder(contract, "orderId", orderId);
  }

  private async readExactOrder(contract: string, field: "orderId" | "origClientOrderId", id: string) {
    const symbol = this.toBinanceSymbol(contract);
    const matches = (row: any) => row?.symbol === symbol &&
      (field === "orderId" ? exchangeIdentifier(row.orderId) === id : row.clientOrderId === id);
    try {
      const order = await this.signedFetch("/fapi/v1/order", { symbol, [field]: id });
      if (!matches(order)) throw new Error("Binance 订单查询标识或合约不匹配");
      return this.normalizeOrderReceipt(order);
    } catch (error) {
      const missing = binanceLookupMissing(error, "/fapi/v1/order");
      if (!missing && !(error instanceof ExchangeReadUnavailableError)) throw error;
      const history = await this.signedFetch("/fapi/v1/allOrders", { symbol, limit: 100, ...(field === "orderId" ? {orderId:id} : {}) });
      if (!Array.isArray(history)) throw new Error("Binance 历史订单返回格式异常");
      const rows = history.filter(matches);
      if (rows.length > 1) throw new Error("Binance 历史订单归属不唯一");
      const order = rows[0];
      if (!order) {
        if (missing && field === "origClientOrderId") throw new OrderLookupNotFoundError("binance", contract, id, error as Error);
        throw error;
      }
      if (!["FILLED", "CANCELED", "EXPIRED", "EXPIRED_IN_MATCH", "REJECTED"].includes(order.status))
        throw new Error("Binance 历史订单尚未核验终态");
      const receipt = this.normalizeOrderReceipt(order);
      if (Number(receipt.filled) > 0 && !(Number.isFinite(Number(receipt.fill_price)) && Number(receipt.fill_price) > 0))
        throw new Error("Binance 历史订单缺少成交均价");
      return receipt;
    }
  }

  private normalizeOrderReceipt(info: any) {
    const gateContract = this.toGateContract(info.symbol);
    const statusMap: any = { NEW: "open", PARTIALLY_FILLED: "open", FILLED: "finished", CANCELED: "cancelled", EXPIRED: "expired", EXPIRED_IN_MATCH: "expired", REJECTED: "rejected" };
    const totalSize = exchangeDecimal(info.origQty, "Binance 订单数量");
    const filled = exchangeDecimal(info.executedQty, "Binance 已成交数量");
    if (!["BUY", "SELL"].includes(info.side) || !(totalSize > 0) || filled < 0 || filled > totalSize ||
        !Object.hasOwn(statusMap, info.status) || (info.status === "FILLED" && filled !== totalSize))
      throw new Error("Binance 订单方向、状态或成交数量无效");
    let size = totalSize;
    if ((info.side || "").toLowerCase() === "sell") size = -size;
    let left = totalSize - filled;
    if ((info.side || "").toLowerCase() === "sell") left = -left;
    let average = String(info.avgPrice || "0");
    if (filled > 0 && info.cumQuote !== undefined) {
      const quote = exchangeDecimal(info.cumQuote, "Binance 订单累计成交额");
      const vwap = quote / filled;
      const reported = Number(average);
      if (quote > 0 && Number.isFinite(vwap) && (reported === 0 || (Number.isFinite(reported) && Math.abs(vwap - reported) <= Math.max(1e-6, Math.abs(reported) * 1e-4)))) {
        average = String(vwap);
      }
    }
    return { id: exchangeIdentifier(info.orderId), clientOrderId: info.clientOrderId, contract: gateContract, size: String(size), left: String(left), filled: String(filled), price: String(info.price || "0"), fill_price: average, status: statusMap[info.status], create_time: Math.floor((info.time || info.updateTime || Date.now()) / 1000),
      positionSide: info.positionSide?.toLowerCase(), orderType: info.type?.toLowerCase(),
      closePosition: info.closePosition === true || info.closePosition === "true",
      reduceOnly: info.reduceOnly === true || info.reduceOnly === "true" };
  }

  async cancelOrder(orderId: string, contract?: string): Promise<any> {
    const order = await this.getOrder(orderId, contract);
    const symbol = this.toBinanceSymbol(order.contract);
    let res: any;
    if (this.isTestnet) {
      res = await this.signedFetch("/fapi/v1/order", { symbol, orderId }, "DELETE");
    } else {
      res = await this.limitedCcxt("trading", () => this.exchange.cancelOrder(orderId, symbol));
    }
    return { id: String(res.id || orderId), status: "cancelled" };
  }

  /** Conditional TP/SL orders are separate from regular open orders. */
  async getOpenConditionalOrders(contract?: string): Promise<any[]> {
    const orders = await this.signedFetch("/fapi/v1/openAlgoOrders", contract ? {symbol: this.toBinanceSymbol(contract)} : {});
    if (!Array.isArray(orders)) throw new Error("Invalid Binance open conditional orders response");
    return orders;
  }

  async getPendingOrderRisk() {
    return binancePendingOrderRisk(path => this.signedFetch(path));
  }

  async getOpenOrders(contract?: string): Promise<any[]> {
    // Use Binance Futures signed REST directly on both mainnet and testnet:
    // avoids CCXT's client-side warnOnFetchOpenOrdersWithoutSymbol error and preserves exact tif/positionSide/clientOrderId.
    const symbol = contract ? this.toBinanceSymbol(contract) : undefined;
    const params: Record<string, string> = {};
    if (symbol) params.symbol = symbol;
    const orders = await this.signedFetch("/fapi/v1/openOrders", params);
    return (Array.isArray(orders) ? orders : []).map((o: any) => {
      const gateContract = this.toGateContract(o.symbol);
      let size = parseFloat(String(o.origQty || o.qty || 0));
      if ((o.side || "").toLowerCase() === "sell") size = -size;
      const filled = parseFloat(String(o.executedQty || 0));
      let left = parseFloat(String(o.origQty || o.qty || 0)) - filled;
      if ((o.side || "").toLowerCase() === "sell") left = -left;
      return {
        id: exchangeIdentifier(o.orderId ?? o.id), contract: gateContract, size: String(size), left: String(left),
        filled: String(filled),
        price: String(o.price || "0"), stopPrice: String(o.stopPrice || "0"),
        status: "open", order_type: String(o.type ?? "").toLowerCase(),
        tif: String(o.timeInForce ?? "").toUpperCase(),
        positionSide: String(o.positionSide ?? "").toUpperCase(),
        clientOrderId: String(o.clientOrderId ?? ""),
        is_reduce_only: binanceOrderReducesExposure(o.side, o.positionSide, o.reduceOnly),
        create_time: Math.floor((o.time || o.updateTime || Date.now()) / 1000),
      };
    });
  }

  async setLeverage(contract: string, leverage: number): Promise<any> {
    this.preparationGeneration++;
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) throw new Error("Binance 杠杆必须为 1–125 的整数");
    // Testnet can report leverage=0 before symbol setup. Only this setup path
    // accepts it; order submission and post-write read-back remain strict.
    const config = await this.ensureModes(contract, true);
    const symbol = this.toBinanceSymbol(contract);
    if (config.leverage === leverage) return { leverage: String(config.leverage), maxNotionalValue: config.maxNotionalValue };
    const confirmed = async (res: any) => {
      if (res?.symbol !== symbol || Number(res?.leverage) !== leverage ||
          !["number", "string"].includes(typeof res?.maxNotionalValue) ||
          !Number.isFinite(Number(res?.maxNotionalValue)) || Number(res.maxNotionalValue) <= 0)
        throw new Error("Binance 未确认杠杆或未返回有效名义金额上限");
      // Binance testnet /fapi/v1/symbolConfig read-replicas can lag several seconds
      // behind POST /fapi/v1/leverage (both uninitialized leverage=0 and stale default 20x -> 2x).
      // Early-exits on the first converged read; mainnet stays single strict read-back.
      const customDelays = (this as { testnetLeverageReadbackDelays?: number[] }).testnetLeverageReadbackDelays;
      const delays = this.isTestnet
        ? (Array.isArray(customDelays) && customDelays.length > 0 ? customDelays : [0, 300, 600, 1000, 1500, 2000, 2500])
        : [0];
      let actual: Awaited<ReturnType<BinanceClient["getTradingConfiguration"]>> | undefined;
      let lastReadError: unknown;
      let attempts = 0;
      for (const delay of delays) {
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        attempts++;
        try {
          actual = await this.getTradingConfiguration(contract);
          if (actual.hedgeMode && actual.marginType === "CROSSED" && actual.leverage === leverage) {
            if (attempts > 1) {
              logger.info(`测试网 ${symbol} 杠杆回读在第 ${attempts} 次收敛 (leverage=${actual.leverage})`);
            }
            break;
          }
        } catch (err) {
          lastReadError = err;
          if (!this.isTestnet || !String((err as any)?.message || err).includes("leverage=0")) throw err;
        }
      }
      if (!actual) throw lastReadError ?? new Error("Binance 杠杆设置后未能核验实际合约配置");
      if (!actual.hedgeMode || actual.marginType !== "CROSSED" || actual.leverage !== leverage)
        throw new Error(
          `Binance 杠杆设置响应与实际合约配置不一致，禁止下单 (${symbol}: expected=${leverage}, actual=${actual.leverage}, marginType=${actual.marginType}, hedgeMode=${actual.hedgeMode})`,
        );
      return { leverage: String(actual.leverage), maxNotionalValue: Math.min(actual.maxNotionalValue, Number(res.maxNotionalValue)) };
    };
    if (this.isTestnet) {
      try {
        const res = await this.signedFetch("/fapi/v1/leverage", { symbol, leverage }, "POST");
        return await confirmed(res);
      } catch (e: any) {
        logger.warn(`测试网设置 ${contract} 杠杆失败: ${e?.message || e}`);
        throw e;
      }
    }
    try {
      const res = await this.limitedCcxt<any>("trading", () => this.exchange.fapiPrivatePostLeverage({ symbol, leverage }));
      return await confirmed(res);
    } catch (e: any) {
      logger.warn(`设置 ${contract} 杠杆失败: ${e?.message || e}`);
      throw e;
    }
  }

  // 中文注释：便捷方法 - 开多/开空（按市场或限价）
  async openLong(contract: string, size: number, price?: number, tif?: string): Promise<any> {
    if (size <= 0) throw new Error(`开多数量必须为正数: ${size}`);
    return this.placeOrder({ contract, size: size, price, tif, reduceOnly: false });
  }

  async openShort(contract: string, size: number, price?: number, tif?: string): Promise<any> {
    if (size <= 0) throw new Error(`开空数量必须为正数: ${size}`);
    return this.placeOrder({ contract, size: -size, price, tif, reduceOnly: false });
  }

  // 中文注释：便捷方法 - 平多/平空（缺省 size 时按当前持仓全平）
  async closeLong(contract: string, size?: number, price?: number, tif?: string): Promise<any> {
    let qty = size;
    if (!Number.isFinite(qty!) || (qty as number) <= 0) {
      const { positions } = await readReductionPositions(this);
      const p = positions.find(p => p.contract === contract && Number(p.size) > 0);
      const sz = p ? Math.abs(parseFloat(p.size)) : 0;
      if (sz <= 0) throw new Error(`无可平多仓位: ${contract}`);
      qty = sz;
    }
    return this.placeOrder({ contract, size: -(qty as number), price, tif, reduceOnly: true });
  }

  async closeShort(contract: string, size?: number, price?: number, tif?: string): Promise<any> {
    let qty = size;
    if (!Number.isFinite(qty!) || (qty as number) <= 0) {
      const { positions } = await readReductionPositions(this);
      const p = positions.find(p => p.contract === contract && Number(p.size) < 0);
      const sz = p ? Math.abs(parseFloat(p.size)) : 0;
      if (sz <= 0) throw new Error(`无可平空仓位: ${contract}`);
      qty = sz;
    }
    return this.placeOrder({ contract, size: (qty as number), price, tif, reduceOnly: true });
  }

  async getFundingRate(contract: string): Promise<any> {
    const symbol = this.toBinanceSymbol(contract);
    const data = await this.publicFetch("/fapi/v1/fundingRate", { symbol, limit: 1 }, 2);
    const item = Array.isArray(data) ? data[0] : data;
    if (!Number.isFinite(observedFundingRate(item?.fundingRate))) throw new Error("Missing funding rate");
    return { r: String(item.fundingRate), t: Math.floor((item.fundingTime || Date.now()) / 1000) };
  }

  async getFundingRateHistory(contract: string, range?: { startTime?: number; endTime?: number; limit?: number }) {
    return loadSettledFundingRates("binance", this.toBinanceSymbol(contract), range,
      params => this.publicFetch("/fapi/v1/fundingRate", params, 2));
  }

  async getOpenInterest(contract: string): Promise<{ openInterest: number; timestamp?: number }> {
    const symbol = this.toBinanceSymbol(contract);
    try {
      const data = await this.publicFetch("/fapi/v1/openInterest", { symbol }, 2);
      const oi = parseFloat(data.openInterest || "0");
      return { openInterest: Number.isFinite(oi) ? oi : 0, timestamp: Date.now() };
    } catch (e: any) {
      logger.warn(`获取 ${contract} OI 失败: ${e?.message || e}`);
      return { openInterest: 0, timestamp: Date.now() };
    }
  }

  /**
   * Rubik 多空比（按账户）- Binance 不支持，返回空数组
   */
  async getLongShortAccountRatio(ccy: string, period: string = "5m", begin?: number, end?: number, limit?: number): Promise<any[]> {
    return [];
  }

  /**
   * Rubik 多空比（按持仓）- Binance 不支持，返回空数组
   */
  async getLongShortPositionRatio(ccy: string, period: string = "5m", begin?: number, end?: number, limit?: number): Promise<any[]> {
    return [];
  }

  /**
   * Rubik 主动买卖量 - Binance 不支持，返回空数组
   */
  async getTakerVolume(ccy: string, instType: string = "SWAP", period: string = "5m", begin?: number, end?: number): Promise<any[]> {
    return [];
  }

  /** Read account-specific tiers without changing the leverage of an existing position. */
  async getLeverageBrackets(contract: string) {
    const symbol = this.toBinanceSymbol(contract);
    const response = await this.signedFetch("/fapi/v1/leverageBracket", { symbol });
    const rows = Array.isArray(response) ? response : [response];
    if (rows.length !== 1 || rows[0]?.symbol !== symbol || !Array.isArray(rows[0].brackets) || !rows[0].brackets.length)
      throw new Error("Binance 杠杆档位返回合约或格式不一致");
    const numeric = (value: unknown): number =>
      typeof value === "number" || (typeof value === "string" && value.trim() !== "") ? Number(value) : Number.NaN;
    const brackets = rows[0].brackets.map((b: any) => ({ initialLeverage: numeric(b?.initialLeverage),
      notionalFloor: numeric(b?.notionalFloor), notionalCap: numeric(b?.notionalCap) }));
    if (brackets.some((b: any) => !Number.isInteger(b.initialLeverage) || b.initialLeverage < 1 ||
      !Number.isFinite(b.notionalFloor) || b.notionalFloor < 0 || !Number.isFinite(b.notionalCap) || b.notionalCap <= b.notionalFloor))
      throw new Error("Binance 杠杆档位数值无效");
    return brackets as Array<{ initialLeverage: number; notionalFloor: number; notionalCap: number }>;
  }

  private async readExchangeInfo(allowStale = true): Promise<any> {
    // Submission preparation requires its own freshly measured network read.
    if (this.preparationReads.getStore())
      return this.publicFetch("/fapi/v1/exchangeInfo", {}, 2);
    const { value, provenance } = await this.readSharedExchangeInfo(allowStale);
    replayReadProvenance(provenance.receipts, provenance.dropped);
    return value;
  }

  private async readSharedExchangeInfo(allowStale: boolean): Promise<ExchangeInfoRead> {
    const now = Date.now();
    const cached = exchangeInfoCache.get(this.isTestnet);
    if (cached && cached.expiresAt > now) return cached.read;
    const pending = exchangeInfoInFlight.get(this.isTestnet);
    if (pending) return pending;
    const load = captureReadProvenance(() => this.publicFetch("/fapi/v1/exchangeInfo", {}, 2), true);
    exchangeInfoInFlight.set(this.isTestnet, load);
    try {
      const read = await load;
      if (Array.isArray(read.value?.symbols) && read.value.symbols.length) {
        const refreshedAt = Date.now();
        exchangeInfoCache.set(this.isTestnet, {
          read,
          expiresAt: refreshedAt + 60_000,
          staleUntil: refreshedAt + 10 * 60_000,
        });
      }
      return read;
    } catch (error) {
      if (allowStale && error instanceof ExchangeReadUnavailableError && cached && cached.staleUntil > Date.now()) {
        logger.warn({ err: error.message }, "Binance exchangeInfo 刷新暂不可用，短期回退使用近期已核验合约规格缓存");
        return cached.read;
      }
      throw error;
    } finally {
      exchangeInfoInFlight.delete(this.isTestnet);
    }
  }

  async getContractInfo(contract: string): Promise<any> {
    const prepared=this.preparedSubmission?.getStore();
    if(prepared?.contract===contract){this.assertPreparationFresh(prepared);return structuredClone(prepared.metadata);}
    const info = await this.readExchangeInfo();
    try {
      const spec = verifiedBinanceSpec(info, contract);
      if (this.rejectedContracts.delete(contract)) this.positionsCache = undefined;
      return spec;
    } catch (error) {
      if (exchangeInfoCache.get(this.isTestnet)?.read.value === info) exchangeInfoCache.delete(this.isTestnet);
      this.rejectedContracts.add(contract);
      this.invalidatePositionsCache();
      throw error;
    }
  }

  async placeProtectiveStop(contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string): Promise<string> {
    const result = await this.signedFetch("/fapi/v1/algoOrder", {
      symbol: this.toBinanceSymbol(contract), algoType: "CONDITIONAL", type: "STOP_MARKET",
      side: side === "long" ? "SELL" : "BUY", positionSide: side.toUpperCase(),
      triggerPrice: formatOrderDecimal(triggerPrice), closePosition: "true", workingType: "MARK_PRICE",
      ...(clientOrderId ? { clientAlgoId: clientOrderId } : {}),
    }, "POST").catch(error => {
      if (error instanceof Error) {
        if (/^Binance POST \/fapi\/v1\/algoOrder failed: 400 \(code -4130\)/.test(error.message))
          throw new ProtectiveStopAlreadyExistsError("Binance -4130");
        if (/^Binance POST \/fapi\/v1\/algoOrder failed: 400 \(code -2021\)/.test(error.message))
          throw new ProtectiveStopTriggerCrossedError("Binance -2021");
        if (/^Binance POST \/fapi\/v1\/algoOrder failed: 400 \(code -2022\)/.test(error.message))
          throw new ProtectiveStopPositionMissingError("Binance -2022");
      }
      throw error;
    });
    if (!result.algoId) throw new Error("Binance 保护单未返回 algoId");
    return exchangeIdentifier(result.algoId);
  }

  async findProtectiveStop(contract: string, side: "long" | "short") {
    const symbol = this.toBinanceSymbol(contract);
    const rows = await this.signedFetch("/fapi/v1/openAlgoOrders", { symbol });
    if (!Array.isArray(rows) || rows.some(row => row?.symbol !== symbol))
      throw new Error("Binance 原生止损列表合约或格式不一致");
    const stops = rows.filter(row => row.positionSide === side.toUpperCase() &&
      row.orderType === "STOP_MARKET" && (row.closePosition === true || row.closePosition === "true"));
    if (stops.length > 1) throw new Error("Binance 同方向全平止损单不唯一");
    return stops.length ? binanceProtectiveStop(stops[0], contract, exchangeIdentifier(stops[0].algoId)) : null;
  }

  async isProtectiveStopOpen(contract: string, orderId: string): Promise<boolean> {
    return (await this.getProtectiveStop(contract, orderId))?.active === true;
  }

  // A triggering conditional is neither cancellable protection nor proof of a fill.
  // Poll only the same algo ID. Never replay the order or accept a different contract.
  private async readTriggerTransition(row: any, contract: string, orderId: string) {
    const clientId = row.clientAlgoId;
    for (const delay of [200, 400, 800, 1200]) {
      if (row.algoStatus !== "TRIGGERING" && row.algoStatus !== "TRIGGERED") break;
      if (row.symbol !== this.toBinanceSymbol(contract) || exchangeIdentifier(row.algoId) !== orderId)
        throw new Error("Binance 触发中的保护单归属不一致");
      await new Promise(resolve => setTimeout(resolve, delay));
      row = await this.signedFetch("/fapi/v1/algoOrder", { algoId: orderId }, "GET");
      if ((clientId && row.clientAlgoId !== clientId) || !["TRIGGERING","TRIGGERED","FINISHED"].includes(row.algoStatus))
        throw new Error("Binance 保护单触发状态异常");
    }
    return binanceProtectiveStop(row, contract, orderId);
  }

  async getProtectiveStop(contract: string, orderId: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await this.signedFetch("/fapi/v1/algoOrder", { algoId: orderId }, "GET");
        return await this.readTriggerTransition(result, contract, orderId);
      } catch (error) {
        const missing = binanceLookupMissing(error, "/fapi/v1/algoOrder");
        if (!missing && !(error instanceof ExchangeReadUnavailableError)) throw error;
        if (!missing || attempt >= 2)
          return this.readProtectiveStopHistory(contract, "algoId", orderId, error);
        if (attempt === 0) {
          const open = await this.signedFetch("/fapi/v1/openAlgoOrders", { symbol: this.toBinanceSymbol(contract) });
          if (!Array.isArray(open)) throw new Error("Binance 原生止损列表格式异常");
          const matches = open.filter(row => row?.algoId != null && exchangeIdentifier(row.algoId) === orderId);
          if (matches.length > 1) throw new Error("Binance 原生止损列表包含重复编号");
          if (matches.length === 1) {
            const stop = binanceProtectiveStop(matches[0], contract, orderId);
            if (!stop?.active) throw new Error("Binance 原生止损列表返回非活动订单");
            return stop;
          }
        }
        // Only reads are repeated. A missing lookup never authorizes another stop submission.
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
  }

  async cancelProtectiveStop(contract: string, orderId: string): Promise<void> {
    await this.signedFetch("/fapi/v1/algoOrder", { algoId: orderId }, "DELETE");
  }

  async placeNativeTakeProfit(contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string): Promise<string> {
    const result = await this.signedFetch("/fapi/v1/algoOrder", {
      symbol: this.toBinanceSymbol(contract),
      algoType: "CONDITIONAL",
      type: "TAKE_PROFIT_MARKET",
      side: side === "long" ? "SELL" : "BUY",
      positionSide: side.toUpperCase(),
      triggerPrice: formatOrderDecimal(triggerPrice),
      closePosition: "true",
      workingType: "MARK_PRICE",
      ...(clientOrderId ? { clientAlgoId: clientOrderId } : {}),
    }, "POST");
    if (!result?.algoId) throw new Error("Binance 原生止盈单未返回 algoId");
    return exchangeIdentifier(result.algoId);
  }

  async findNativeTakeProfit(contract: string, side: "long" | "short"): Promise<{ id: string; contract: string; side: "long" | "short"; triggerPrice: number; active: boolean } | null> {
    const symbol = this.toBinanceSymbol(contract);
    const rows = await this.signedFetch("/fapi/v1/openAlgoOrders", { symbol });
    if (!Array.isArray(rows) || rows.some(row => row?.symbol !== symbol)) throw new Error("Binance 原生止盈列表合约或格式异常");
    const matches = rows.filter(
      (row: any) =>
        row?.symbol === symbol &&
        row?.positionSide === side.toUpperCase() &&
        row?.orderType === "TAKE_PROFIT_MARKET" &&
        (row?.closePosition === true || row?.closePosition === "true") &&
        row?.algoStatus === "NEW",
    );
    if (!matches.length) return null;
    if (matches.length !== 1) throw new Error("Binance 同方向全平止盈单不唯一");
    const target = matches[0];
    const tp = Number(target.triggerPrice);
    if (!Number.isFinite(tp) || tp <= 0 || target.side !== (side === "short" ? "BUY" : "SELL"))
      throw new Error("Binance 原生止盈触发价或方向异常");
    return {
      id: exchangeIdentifier(target.algoId),
      contract,
      side,
      triggerPrice: tp,
      active: true,
    };
  }

  async cancelNativeTakeProfit(contract: string, orderId: string): Promise<void> {
    await this.signedFetch("/fapi/v1/algoOrder", { algoId: orderId }, "DELETE");
  }

  async getWhitelistRankingTickers(book: boolean) {
    return this.publicFetch(book ? "/fapi/v1/ticker/bookTicker" : "/fapi/v1/ticker/24hr");
  }

  async getAllContracts(): Promise<any[]> {
    const info = await this.readExchangeInfo(false);
    if (!Array.isArray(info?.symbols)) throw new Error("Binance 合约目录格式无效");
    return (info.symbols || [])
      .filter((s: any) => s.quoteAsset === "USDT" && s.marginAsset === "USDT" && s.contractType === "PERPETUAL" && String(s.underlyingType).toUpperCase() !== "EQUITY" && s.status === "TRADING")
      .map((s: any) => {
        const gateContract = this.toGateContract(s.symbol);
        const lotFilter = (s.filters || []).find((f: any) => f.filterType === "LOT_SIZE") || {};
        return {
          name: gateContract,
          symbol: s.symbol,
          network: this.isTestnet ? "testnet" : "live",
          status: s.status,
          listedAt: s.onboardDate,
          contractType: s.contractType,
          quoteAsset: s.quoteAsset,
          marginAsset: s.marginAsset,
          orderSizeMin: parseFloat(lotFilter.minQty || "0.001"),
          orderSizeMax: parseFloat(lotFilter.maxQty || "1000000"),
          lotSize: parseFloat(lotFilter.stepSize || "0.001"),
        };
      });
  }

  /**
   * Binance TradFi US Equity USDT perpetual contracts (contractType = TRADIFI_PERPETUAL, underlyingType = EQUITY).
   * Kept strictly separate from crypto PERPETUAL getAllContracts() so crypto scanner/quant/portfolio stay isolated.
   */
  async getTradFiEquityContracts(): Promise<any[]> {
    const info = await this.readExchangeInfo(false);
    if (!Array.isArray(info?.symbols)) throw new Error("Binance 合约目录格式无效");
    return (info.symbols || [])
      .filter(
        (s: any) =>
          s.quoteAsset === "USDT" &&
          s.marginAsset === "USDT" &&
          s.contractType === "TRADIFI_PERPETUAL" &&
          String(s.underlyingType || "").toUpperCase() === "EQUITY" &&
          s.status === "TRADING",
      )
      .map((s: any) => {
        const gateContract = this.toGateContract(s.symbol);
        const lotFilter = (s.filters || []).find((f: any) => f.filterType === "LOT_SIZE") || {};
        const priceFilter = (s.filters || []).find((f: any) => f.filterType === "PRICE_FILTER") || {};
        const minNotionalFilter = (s.filters || []).find((f: any) => f.filterType === "MIN_NOTIONAL") || {};
        return {
          name: gateContract,
          symbol: s.symbol,
          network: this.isTestnet ? "testnet" : "live",
          status: s.status,
          listedAt: s.onboardDate,
          contractType: s.contractType,
          underlyingType: s.underlyingType,
          underlyingSubType: Array.isArray(s.underlyingSubType) ? s.underlyingSubType : [],
          quoteAsset: s.quoteAsset,
          marginAsset: s.marginAsset,
          orderSizeMin: parseFloat(lotFilter.minQty || "0.01"),
          orderSizeMax: parseFloat(lotFilter.maxQty || "100000"),
          lotSize: parseFloat(lotFilter.stepSize || "0.01"),
          tickSize: parseFloat(priceFilter.tickSize || "0.01"),
          minNotional: parseFloat(minNotionalFilter.notional || "5"),
        };
      });
  }

  async getOrderBook(contract: string, limit: number = 10): Promise<any> {
    const symbol = this.toBinanceSymbol(contract);
    const ob = await this.publicFetch("/fapi/v1/depth", { symbol, limit: Math.min(limit, 500) }, 2);
    return { exchangeTimestamp: Number(ob.T) || null, bids: (ob.bids || []).map((b: any) => ({ p: String(b[0]), s: String(b[1]) })), asks: (ob.asks || []).map((a: any) => ({ p: String(a[0]), s: String(a[1]) })) };
  }

  async getMyTrades(contract?: string, limit: number = 10): Promise<any[]> {
    if (this.isTestnet) return [];
    const symbol = contract ? this.toBinanceSymbol(contract) : undefined;
    const trades = await this.limitedCcxt<any[]>("account", () => this.exchange.fetchMyTrades(symbol, undefined, Math.min(limit, 100)));
    return trades.map((t: any) => ({ contract: this.toGateContract(t.symbol), id: String(t.id), order_id: String(t.order || ""), size: ((t.side || "").toLowerCase() === "sell") ? `-${t.amount}` : String(t.amount), price: String(t.price), fee: String(t.fee?.cost || "0"), time: Math.floor(((t.timestamp as number) || Date.now()) / 1000) }));
  }

  async getProtectiveStopByClientId(contract: string, clientOrderId: string) {
    try {
      const result = await this.signedFetch("/fapi/v1/algoOrder", { clientAlgoId: clientOrderId }, "GET");
      if (result.clientAlgoId !== clientOrderId) throw new Error("Binance 保护单客户端标识不一致");
      return await this.readTriggerTransition(result, contract, exchangeIdentifier(result.algoId));
    } catch (error) {
      if (!binanceLookupMissing(error, "/fapi/v1/algoOrder") && !(error instanceof ExchangeReadUnavailableError)) throw error;
      return this.readProtectiveStopHistory(contract, "clientAlgoId", clientOrderId, error);
    }
  }

  private async readProtectiveStopHistory(contract: string, field: "algoId" | "clientAlgoId", id: string, cause: unknown) {
    const symbol = this.toBinanceSymbol(contract);
    const history = await this.signedFetch("/fapi/v1/allAlgoOrders", { symbol, limit: 100, ...(field === "algoId" ? {algoId:id} : {}) });
    if (!Array.isArray(history)) throw new Error("Binance 历史条件单返回格式异常");
    const rows = history.filter(row => row?.symbol === symbol &&
      (field === "algoId" ? exchangeIdentifier(row.algoId) === id : row.clientAlgoId === id));
    if (rows.length > 1) throw new Error("Binance 历史条件单归属不唯一");
    const order = rows[0];
    if (!order) throw cause;
    if (!["FINISHED", "CANCELED", "EXPIRED", "REJECTED"].includes(order.algoStatus))
      throw new Error("Binance 历史条件单尚未核验终态");
    return binanceProtectiveStop(order, contract, exchangeIdentifier(order.algoId));
  }

  async getOrderByClientId(clientOrderId: string, contract: string): Promise<any> {
    return this.readExactOrder(contract, "origClientOrderId", clientOrderId);
  }

  async getExecutionFills(contract: string, range: ExecutionFillRange) {
    return binanceExecutionFills(contract, this.toBinanceSymbol(contract), range,
      params => this.signedFetch("/fapi/v1/userTrades", params));
  }

  async getFundingPayments(range: ExecutionFillRange) {
    return binanceFundingPayments(range, params => this.signedFetch("/fapi/v1/income", params));
  }

  async getPositionHistory(contract?: string, limit: number = 100, offset: number = 0): Promise<any[]> {
    // 中文注释：使用收入记录 REALIZED_PNL 近似表示历史平仓记录
    const params: Record<string, any> = { incomeType: "REALIZED_PNL", limit: Math.min(limit, 1000) };
    if (contract) params.symbol = this.toBinanceSymbol(contract);
    const rows = await this.signedFetch("/fapi/v1/income", params, "GET");
    return (rows || []).map((r: any) => ({
      contract: this.toGateContract(r.symbol || (contract ? this.toBinanceSymbol(contract) : "")),
      size: "0", // 中文注释：Binance income 不含平仓数量，如需可通过 userTrades 重构
      price: String(r.markPrice || r.tranPrice || r.price || "0"),
      pnl: String(r.income || "0"),
      fee: String(r.fee || "0"),
      close_time: Math.floor(((r.time as number) || Date.now()) / 1000),
    }));
  }

  async getSettlementHistory(contract?: string, limit: number = 100, offset: number = 0): Promise<any[]> {
    // 中文注释：复用 income REALIZED_PNL 作为结算历史的近似替代
    return this.getPositionHistory(contract, limit, offset);
  }

  async getOrderHistory(contract?: string, limit: number = 10): Promise<any[]> {
    if (this.isTestnet) return [];
    const symbol = contract ? this.toBinanceSymbol(contract) : undefined;
    const orders = await this.limitedCcxt<any[]>("account", () => this.exchange.fetchOrders(symbol, undefined, Math.min(limit, 100)));
    return orders
      .filter((o: any) => (o.status || "").toLowerCase() === "closed")
      .map((o: any) => {
        const gateContract = this.toGateContract(o.symbol);
        let size = parseFloat(String(o.amount || 0));
        if ((o.side || "").toLowerCase() === "sell") size = -size;
        return { id: String(o.id || o.orderId || ""), contract: gateContract, size: String(size), price: String(o.price || "0"), fill_price: String(o.average || o.cost && o.amount ? (Number(o.cost) / Number(o.amount)) : "0"), status: "finished", create_time: Math.floor(((o.timestamp as number) || Date.now()) / 1000), finish_time: Math.floor((((o.lastTradeTimestamp as number) || o.timestamp || Date.now()) / 1000)) };
      });
  }

  async getFeeRates(contract: string): Promise<{ maker: number; taker: number }> {
    const symbol = this.toBinanceSymbol(contract);
    const now = Date.now();
    const cached = this.feeCache.get(symbol);
    const TTL = 60_000; // 60秒缓存
    if (cached && now - cached.ts < TTL) {
      return { maker: cached.maker, taker: cached.taker };
    }
    if (this.isTestnet) {
      const fallback = { maker: 0.0002, taker: 0.0005 };
      this.feeCache.set(symbol, { ...fallback, ts: now });
      return fallback;
    }
    try {
      const data = await this.limitedCcxt<any>("account", () => this.exchange.fapiPrivateGetCommissionRate({ symbol }));
      const maker = parseFloat(data.makerCommission || "0");
      const taker = parseFloat(data.takerCommission || "0");
      this.feeCache.set(symbol, { maker, taker, ts: now });
      return { maker, taker };
    } catch {
      const fallback = { maker: 0.0002, taker: 0.0005 };
      this.feeCache.set(symbol, { ...fallback, ts: now });
      return fallback;
    }
  }
}

let binanceClientInstance: BinanceClient | null = null;

export function createBinanceClient(): BinanceClient {
  if (binanceClientInstance) return binanceClientInstance;
  const apiKey = process.env.BINANCE_API_KEY;
  const apiSecret = process.env.BINANCE_API_SECRET;
  const useTestnet = process.env.BINANCE_USE_TESTNET === "true";
  if (!apiKey || !apiSecret) {
    throw new Error("BINANCE_API_KEY 和 BINANCE_API_SECRET 必须在环境变量中设置");
  }
  binanceClientInstance = new BinanceClient(apiKey, apiSecret, useTestnet);
  return binanceClientInstance;
}
