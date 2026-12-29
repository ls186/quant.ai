import { bindGateExposure, positionExposure, type ExchangePosition } from "./positionExposure";
import {timedRequest} from "../marketDiscovery/cost";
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
 * Gate.io USDT 永续合约原生 fetch 客户端（HMAC-SHA512 签名 + int64 保真解析）
 * 彻底移除 gate-api SDK 的 ObjectSerializer 字段裁剪与 BigInt 序列化风险，
 * 对齐 Binance 黄金基准的全部交易安全、保护单闭环与精确对账契约。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as crypto from "node:crypto";
import { createLogger } from "../utils/loggerUtils";
import { RISK_PARAMS } from "../config/riskParams";
import { contractNumber, floorOrderQuantity, alignContractPrice, formatOrderDecimal } from "../utils/orderUtils";
import { exchangeIdentifier } from "../utils/exchangeIdentifier";
import { exchangeDecimal, optionalExchangeDecimal } from "../utils/exchangeDecimal";
import { getExchangeCapabilities } from "./exchangeCapabilities";
import { exchangeRateLimiter, noteExchangeRateLimit, scheduleExchangeRequest, type ExchangeEndpointGroup } from "./exchangeRateLimiter";
import { gatePrivateRestBaseUrl, gatePublicRestBaseUrl } from "./gateEndpointConfig";
import { parseGateSignedJson, encodeGateClientOrderId, decodeGateClientOrderId } from "./gateSignedJson";
import { observedFundingRate, loadSettledFundingRates } from "./fundingRateHistory";
import { installExecutionCostObserver } from "./executionCostEvidence";
import { recordExecutionClock } from "./executionClockEvidence";
import { parseMarkPrice } from "./markPriceObservation";
import { OrderNotSubmittedError, TradingInstrumentUnavailableError, checkOrderBeforeSend } from "./orderSubmissionError";
import { OrderLookupNotFoundError } from "./orderLookupNotFound";
import { UnavailableMarginError, ExchangeReadUnavailableError, PositionSnapshotInvalidatedError } from "./exchangeReadFailure";
import { ProtectiveStopAlreadyExistsError, ProtectiveStopPositionMissingError, ProtectiveStopTriggerCrossedError } from "./protectiveStopConflict";
import { gateExecutionFills, type ExecutionFillRange } from "./executionFills";
import { gateFundingPayments } from "./fundingPayments";
import { gatePendingOrderRisk } from "./pendingOrderRisk";
import { gateProtectiveStop, type ProtectiveStopDetails } from "./protectiveStopDetails";

const logger = createLogger({
  name: "gate-client",
  level: "info",
});

const GATE_API_PREFIX = "/api/v4";
const GATE_PREPARATION_MAX_AGE_MS = 2000;
const GATE_CONTRACT_INFO_TTL_MS = 60_000;
const GATE_PRICE_ORDER_EXPIRATION_SEC = 2592000; // 30 days (Gate V4 max)
const GATE_POSITION_MODES = new Set(["single", "dual_long", "dual_short"]);
const GATE_CONTRACT_PATTERN = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*_[\p{L}\p{N}]+$/u;

function classifyGateEndpoint(path: string, method: string): ExchangeEndpointGroup {
  const m = method.toUpperCase();
  if (path.includes("/tickers")) return "ticker";
  if (path.includes("/contracts") || path.includes("/risk_limit_tiers")) return "exchangeInfo";
  if (path.includes("/candlesticks")) return "candles";
  if (path.includes("/order_book")) return "orderbook";
  if (path.includes("/funding_rate")) return "funding";
  if (path.includes("/contract_stats")) return "openInterest";
  if (path.includes("/accounts") || path.includes("/positions") || path.includes("/account_book") || path.includes("/position_close") || path.includes("/fee")) return "account";
  if (m === "GET" && (path.includes("/orders") || path.includes("/price_orders") || path.includes("/my_trades"))) return "pendingOrders";
  if (path.includes("/orders") || path.includes("/price_orders") || path.includes("/dual_mode") || path.includes("/leverage")) return "trading";
  return "other";
}

function isGatePublicPath(path: string, method: string): boolean {
  if (method.toUpperCase() !== "GET") return false;
  return (
    path.includes("/contracts") ||
    path.includes("/tickers") ||
    path.includes("/candlesticks") ||
    path.includes("/order_book") ||
    path.includes("/funding_rate") ||
    path.includes("/contract_stats") ||
    path.includes("/risk_limit_tiers") ||
    path.includes("/spot/time")
  );
}

function normalizeGateInterval(interval: string): string {
  const raw = String(interval || "5m").trim().toLowerCase();
  const allowed = new Set(["10s", "1m", "5m", "15m", "30m", "1h", "4h", "8h", "1d", "7d", "30d"]);
  if (allowed.has(raw)) return raw;
  if (raw === "1w") return "7d";
  return raw;
}

function normalizeGateStatsInterval(period: string): string {
  const raw = String(period || "5m").trim().toLowerCase();
  const map: Record<string, string> = {
    "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1h", "4h": "4h", "1d": "1d",
  };
  return map[raw] || "5m";
}

function isGateNetworkError(error: any): boolean {
  const causeCode = String(error?.cause?.code || "");
  return (
    error?.name === "TypeError" ||
    error?.name === "AbortError" ||
    error?.name === "TimeoutError" ||
    (typeof error?.message === "string" && (error.message.includes("fetch failed") || error.message.includes("socket disconnected"))) ||
    ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"].includes(causeCode)
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeGateContractMetadata(raw: any, contractName?: string) {
  const name = String(raw?.name || contractName || "");
  const enableDecimal = raw?.enable_decimal === true || raw?.enableDecimal === true;
  const rawMin = raw?.order_size_min ?? raw?.orderSizeMin;
  const orderSizeMin = contractNumber(rawMin);
  const orderSizeMax = contractNumber(raw?.order_size_max ?? raw?.orderSizeMax);
  const quantoMultiplier = contractNumber(raw?.quanto_multiplier ?? raw?.quantoMultiplier);
  const priceTick = parseFloat(String(raw?.order_price_round ?? raw?.orderPriceRound ?? raw?.priceTick ?? "0")) || 0;
  const lotSize = enableDecimal ? orderSizeMin : 1;
  return {
    ...raw,
    name,
    status: raw?.in_delisting ? "delisting" : "live",
    enableDecimal,
    enable_decimal: enableDecimal,
    orderSizeMin,
    orderSizeMax,
    marketOrderSizeMin: orderSizeMin,
    marketOrderSizeMax: orderSizeMax,
    marketLotSize: lotSize,
    minNotional: 0,
    lotSize,
    quantoMultiplier,
    priceTick,
    priceTickZeroAllowed: false,
    maxLeverage: Number(raw?.leverage_max ?? raw?.leverageMax ?? 100),
  };
}

function verifiedGateContract(raw: any, contract: string) {
  if (!raw || raw.name !== contract || !GATE_CONTRACT_PATTERN.test(contract) || !contract.endsWith("_USDT")
    || (raw.type && raw.type !== "direct") || (raw.settle && String(raw.settle).toUpperCase() !== "USDT"))
    throw new Error("Gate contract identity mismatch");
  const decimal = (...names: string[]) => {
    const values = names.filter(name => raw[name] !== undefined).map(name => exchangeDecimal(raw[name], "Gate " + name));
    if (!values.length || values.some(value => value <= 0 || value !== values[0]))
      throw new Error("Invalid or conflicting Gate " + names[0]);
    return values[0];
  };
  decimal("quanto_multiplier", "quantoMultiplier");
  decimal("order_price_round", "orderPriceRound", "priceTick");
  if (raw.enable_decimal !== undefined && raw.enableDecimal !== undefined && raw.enable_decimal !== raw.enableDecimal)
    throw new Error("Conflicting Gate decimal flags");
  const info = normalizeGateContractMetadata(raw, contract);
  if (info.enableDecimal || raw.order_size_min !== undefined || raw.orderSizeMin !== undefined)
    decimal("order_size_min", "orderSizeMin");
  if (raw.order_size_max !== undefined || raw.orderSizeMax !== undefined) {
    if (decimal("order_size_max", "orderSizeMax") < info.orderSizeMin) throw new Error("Invalid Gate order size limits");
  }
  if ((raw.lotSize !== undefined || raw.lot_size !== undefined) && decimal("lotSize", "lot_size") !== info.lotSize)
    throw new Error("Conflicting Gate lot size");
  return info;
}

function assertGateTradingEnabled(info: any) {
  if (info.in_delisting === true || info.inDelisting === true || info.trade_disabled === true || info.tradeDisabled === true)
    throw new TradingInstrumentUnavailableError("Gate contract unavailable: " + info.name);
}

// Keep request identity across state changes so even an expired read fences older generations.
type GateSpecRead = {
  result: { state: "pending" | "rejected" | "expired" }
    | { state: "verified"; data: ReturnType<typeof verifiedGateContract>; ts: number };
};
type GatePositionSnapshot = { seq: number; revision: number; ok: true; data: any[]; ts: number; specDeadline: number };

export class GateClient {
  readonly capabilities = getExchangeCapabilities("gate");
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly isTestnet: boolean;
  private readonly settle = "usdt";
  /**
   * Optional test-override hook bag so existing offline safety tests that stub
   * `client.futuresApi.listPositions / createFuturesOrder / createPriceTriggeredOrder`
   * remain 100% compatible while production traffic uses native fetch exclusively.
   */
  public futuresApi: Record<string, (...args: any[]) => Promise<any>> = {};

  private modeSetupTail: Promise<unknown> = Promise.resolve();
  private preparationGeneration = 0;
  private readonly preparedSubmission = new AsyncLocalStorage<{
    key: string;
    contract: string;
    metadata: any;
    specRead: GateSpecRead;
    configuration: { hedgeMode: boolean; marginType: "CROSSED" | "ISOLATED"; leverage: number; maxNotionalValue: number };
    requestedAt: number;
    generation: number;
    consumed: boolean;
  }>();

  private timeOffsetMs: number | null = null;
  private timeOffsetUpdatedAt = 0;
  private feeCache: Map<string, { maker: number; taker: number; ts: number }> = new Map();
  private readonly contractInfoCache = new Map<string, GateSpecRead>();
  private positionsCache?: GatePositionSnapshot;
  private positionsInFlight: Promise<GatePositionSnapshot> | null = null;
  private positionsRevision = 0;
  private positionsReadSequence = 0;
  private positionsLatestOutcome?:
    | GatePositionSnapshot
    | { seq: number; revision: number; ok: false; error: unknown };
  private readonly positionsCacheTtlMs = 1500;

  constructor(
    apiKey: string,
    apiSecret: string,
    useTestnet = process.env.GATE_USE_TESTNET === "true",
  ) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.isTestnet = useTestnet;
    installExecutionCostObserver(this, { exchange: "gate", testnet: useTestnet, apiKey });
    logger.info(useTestnet ? "使用 GATE 测试网 (原生 fetch)" : "使用 GATE 正式网 (原生 fetch)");
  }

  private invalidatePositionsCache(): void {
    this.positionsRevision++;
    this.positionsCache = undefined;
    this.positionsInFlight = null;
    this.positionsLatestOutcome = undefined;
  }

  private sign(method: string, fullPath: string, queryString: string, bodyStr: string, timestampSec: string): string {
    const hashedPayload = crypto.createHash("sha512").update(bodyStr).digest("hex");
    const signStr = `${method.toUpperCase()}\n${fullPath}\n${queryString}\n${hashedPayload}\n${timestampSec}`;
    return crypto.createHmac("sha512", this.apiSecret).update(signStr).digest("hex");
  }

  private async ensureTimeOffset(force = false): Promise<void> {
    const now = Date.now();
    if (!force && this.timeOffsetMs !== null && now - this.timeOffsetUpdatedAt < 60_000) return;
    try {
      const requestedAt = Date.now();
      const base = gatePrivateRestBaseUrl(this.isTestnet);
      const response = await fetch(`${base}${GATE_API_PREFIX}/spot/time`, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return;
      const data = await response.json() as { server_time?: number };
      const receivedAt = Date.now();
      const serverTime = Number(data?.server_time);
      if (Number.isFinite(serverTime) && serverTime > 0) {
        this.timeOffsetMs = serverTime - receivedAt;
        this.timeOffsetUpdatedAt = receivedAt;
        recordExecutionClock(this, {
          exchange: "gate",
          host: base,
          testnet: this.isTestnet,
          requestedAt,
          receivedAt,
          serverTime,
        });
      }
    } catch {
      if (this.timeOffsetMs === null) this.timeOffsetMs = 0;
    }
  }

  public async request(
    method: string,
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
    body?: Record<string, unknown>,
    options?: {
      beforeSend?: () => void | Promise<void>;
      contract?: string;
      lookupId?: string;
      protectiveStopContext?: boolean;
      allowNotFoundNull?: boolean;
    },
  ): Promise<any> {
    const methodUpper = method.toUpperCase();
    const isPublic = isGatePublicPath(path, methodUpper);
    const fullPath = `${GATE_API_PREFIX}${path.startsWith("/") ? path : `/${path}`}`;
    const searchParams = new URLSearchParams();
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") {
          searchParams.append(k, String(v));
        }
      }
    }
    const queryString = searchParams.toString();
    const bodyStr = body !== undefined ? JSON.stringify(body) : "";
    const baseUrl = isPublic ? gatePublicRestBaseUrl(this.isTestnet) : gatePrivateRestBaseUrl(this.isTestnet);
    const url = `${baseUrl}${fullPath}${queryString ? `?${queryString}` : ""}`;
    const group = classifyGateEndpoint(path, methodUpper);
    // Write operations MUST NEVER auto-retry; reads retry bounded transient errors.
    const maxRetries = methodUpper === "GET" ? 2 : 0;

    let lastError: any;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        if (!isPublic) {
          await this.ensureTimeOffset();
        }
        await exchangeRateLimiter.acquire("gate", group);
        await checkOrderBeforeSend(options?.beforeSend);

        const headers: Record<string, string> = {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Gate-Size-Decimal": "1",
        };
        if (!isPublic) {
          const tsSec = String(Math.floor((Date.now() + (this.timeOffsetMs ?? 0)) / 1000));
          headers.KEY = this.apiKey;
          headers.Timestamp = tsSec;
          headers.SIGN = this.sign(methodUpper, fullPath, queryString, bodyStr, tsSec);
        }

        const response = await timedRequest("gate",group,()=>fetch(url, {
          method: methodUpper,
          headers,
          body: methodUpper !== "GET" && methodUpper !== "HEAD" && bodyStr ? bodyStr : undefined,
          redirect: "error",
          signal: controller.signal,
        }));
        if(response.status===429)noteExchangeRateLimit(group,"HTTP 429","gate",response.headers);
        const rawText = await response.text();
        clearTimeout(timeout);

        let parsed: any = null;
        if (rawText.trim().length > 0) {
          try {
            parsed = parseGateSignedJson(rawText);
          } catch (parseErr) {
            if (methodUpper === "GET" && response.status >= 500 && attempt < maxRetries) {
              await sleep(400 * (attempt + 1));
              continue;
            }
            if (methodUpper === "GET" && response.status >= 500) {
              throw new ExchangeReadUnavailableError(`Gate GET ${path}: HTTP ${response.status} non-JSON response`);
            }
            throw parseErr;
          }
        }

        if (response.ok) {
          return parsed;
        }

        const label = String(parsed?.label || "").toUpperCase();
        const detail = String(parsed?.detail || parsed?.message || response.statusText || "Unknown Gate error");

        if (response.status === 429 || label === "TOO_MANY_REQUESTS") {
          if(response.status!==429)noteExchangeRateLimit(group, `HTTP ${response.status} ${label}`, "gate",response.headers);
          if (methodUpper === "GET" && attempt < maxRetries) {
            await sleep(600 * Math.pow(2, attempt));
            continue;
          }
          if (methodUpper === "GET") {
            throw new ExchangeReadUnavailableError(`Gate GET ${path}: rate limited (${label || response.status})`);
          }
        }

        if (response.status >= 500) {
          if (methodUpper === "GET" && attempt < maxRetries) {
            await sleep(500 * Math.pow(2, attempt));
            continue;
          }
          if (methodUpper === "GET") {
            throw new ExchangeReadUnavailableError(`Gate GET ${path}: HTTP ${response.status} ${detail}`);
          }
        }

        if (label === "ORDER_NOT_FOUND" || label === "AUTO_ORDER_NOT_FOUND" || (response.status === 404 && (path.includes("/orders/") || path.includes("/price_orders/")))) {
          if (options?.allowNotFoundNull) return null;
          throw new OrderLookupNotFoundError("gate", options?.contract || "", options?.lookupId || "", new Error(`Gate ${label || 404}: ${detail}`));
        }

        if (label === "CONTRACT_NOT_FOUND" || label === "CONTRACT_NO_COUNTER") {
          throw new TradingInstrumentUnavailableError(`Gate 合约不可交易 (${label}): ${detail}`);
        }

        if (options?.protectiveStopContext) {
          if (label === "POSITION_NOT_FOUND" || label === "POSITION_EMPTY" || /position.*not.*found|no position/i.test(detail)) {
            throw new ProtectiveStopPositionMissingError(`Gate ${label || "POSITION_NOT_FOUND"}`);
          }
          if (label === "AUTO_INVALID_PARAM" && /trigger|immediately|mark price/i.test(detail)) {
            throw new ProtectiveStopTriggerCrossedError(`Gate ${label}`);
          }
          if (/duplicate|already exists/i.test(detail)) {
            throw new ProtectiveStopAlreadyExistsError(`Gate ${label}: ${detail}`);
          }
        }

        if (
          methodUpper === "POST" &&
          path.endsWith("/orders") &&
          ["ORDER_POC_IMMEDIATE", "ORDER_FOK", "INSUFFICIENT_AVAILABLE", "PRICE_OVER_LIMIT", "RISK_LIMIT_EXCEEDED", "INVALID_PARAM_VALUE"].includes(label)
        ) {
          throw new OrderNotSubmittedError(`Gate 委托被明确拒绝 (${label}): ${detail}`);
        }

        throw new Error(`Gate API Error (${response.status} ${label || "ERROR"}): ${detail}`);
      } catch (error: any) {
        clearTimeout(timeout);
        lastError = error;
        if (
          error instanceof OrderNotSubmittedError ||
          error instanceof OrderLookupNotFoundError ||
          error instanceof TradingInstrumentUnavailableError ||
          error instanceof ProtectiveStopPositionMissingError ||
          error instanceof ProtectiveStopTriggerCrossedError ||
          error instanceof ProtectiveStopAlreadyExistsError
        ) {
          throw error;
        }
        if (methodUpper === "GET" && isGateNetworkError(error)) {
          if (attempt < maxRetries) {
            await sleep(400 * Math.pow(2, attempt));
            continue;
          }
          throw new ExchangeReadUnavailableError(`Gate GET ${path}: ${error?.message || "network unavailable"}`);
        }
        throw error;
      }
    }
    throw lastError;
  }

  // ===================== 账户配置、杠杆与准备快照 =====================

  async assertTradingInstrumentAvailable(contract: string): Promise<void> {
    try {
      const prepared = this.preparedSubmission?.getStore();
      const info = await this.getContractInfo(contract, prepared?.contract !== contract);
      assertGateTradingEnabled(info);
    } catch (error) {
      if (error instanceof TradingInstrumentUnavailableError || error instanceof OrderNotSubmittedError) throw error;
      throw new OrderNotSubmittedError(error);
    }
  }

  async getLeverageBrackets(contract: string): Promise<Array<{ initialLeverage: number; notionalFloor: number; notionalCap: number }>> {
    const rows = await this.request("GET", `/futures/${this.settle}/risk_limit_tiers`, { contract });
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error(`Gate 风险限额档位为空: ${contract}`);
    }
    let prevCap = 0;
    return rows.map((row: any) => {
      const maxLev = Math.floor(Number(row.leverage_max ?? row.leverageMax));
      const cap = Number(row.risk_limit ?? row.riskLimit);
      if (!Number.isInteger(maxLev) || maxLev < 1 || !Number.isFinite(cap) || cap <= 0) {
        throw new Error(`Gate 风险限额档位数据无效: ${contract}`);
      }
      const floor = prevCap;
      prevCap = Math.max(prevCap, cap);
      return { initialLeverage: maxLev, notionalFloor: floor, notionalCap: cap };
    });
  }

  async getTradingConfiguration(contract: string, spec?: Promise<any>): Promise<{ hedgeMode: boolean; marginType: "CROSSED" | "ISOLATED"; leverage: number; maxNotionalValue: number }> {
    const account = await this.getFuturesAccount();
    const dual = Boolean(account.inDualMode ?? account.in_dual_mode);
    let posData: any = null;
    try {
      posData = dual
        ? await this.request("GET", `/futures/${this.settle}/dual_comp/positions/${encodeURIComponent(contract)}`)
        : await this.request("GET", `/futures/${this.settle}/positions/${encodeURIComponent(contract)}`);
    } catch (err: any) {
      const msg = String(err?.message || "");
      if (msg.includes("POSITION_NOT_FOUND")) {
        // Gate 新账户未初始化该合约仓位记录时返回 400 POSITION_NOT_FOUND（等价于杠杆未显式设置，需先 setLeverage 初始化）
        const info = await (spec ?? this.getContractInfo(contract)).catch(() => null);
        const defaultRiskLimit = Number(info?.risk_limit_base ?? info?.riskLimitBase ?? Number.MAX_SAFE_INTEGER);
        return {
          hedgeMode: dual,
          marginType: "CROSSED",
          leverage: 0,
          maxNotionalValue: Number.isFinite(defaultRiskLimit) && defaultRiskLimit > 0 ? defaultRiskLimit : Number.MAX_SAFE_INTEGER,
        };
      }
      throw err;
    }
    const rows = Array.isArray(posData) ? posData : posData ? [posData] : [];
    if (rows.length === 0) {
      throw new Error(`Gate 未返回合约 ${contract} 的仓位配置`);
    }
    const primary = rows[0];
    const rawLev = Number(primary.leverage ?? 0);
    const crossLimit = Number(primary.cross_leverage_limit ?? primary.crossLeverageLimit ?? 0);
    const isCross = rawLev === 0;
    const effectiveLeverage = isCross ? crossLimit : rawLev;
    if (!Number.isFinite(effectiveLeverage) || effectiveLeverage < 0) {
      throw new Error(`Gate 合约 ${contract} 杠杆读取无效: leverage=${primary.leverage}, cross_leverage_limit=${primary.cross_leverage_limit}`);
    }
    const maxNotionalValue = Number(primary.risk_limit ?? primary.riskLimit ?? Number.MAX_SAFE_INTEGER);
    return {
      hedgeMode: dual,
      marginType: isCross ? "CROSSED" : "ISOLATED",
      leverage: Math.round(effectiveLeverage),
      maxNotionalValue: Number.isFinite(maxNotionalValue) && maxNotionalValue > 0 ? maxNotionalValue : Number.MAX_SAFE_INTEGER,
    };
  }

  private async ensureDualMode(): Promise<void> {
    const run = async () => {
      this.preparationGeneration++;
      const acc = await this.getFuturesAccount();
      if (acc.inDualMode === true || acc.in_dual_mode === true) return;
      logger.info("切换 Gate 合约账户为双向持仓模式 (dual_mode=true)");
      try {
        await this.request("POST", `/futures/${this.settle}/dual_mode`, { dual_mode: true });
      } catch (err: any) {
        const verify = await this.getFuturesAccount().catch(() => null);
        if (verify && (verify.inDualMode === true || verify.in_dual_mode === true)) return;
        throw new OrderNotSubmittedError(`Gate 切换双向持仓失败: ${err?.message || err}`);
      }
      const verified = await this.getFuturesAccount();
      if (!(verified.inDualMode === true || verified.in_dual_mode === true)) {
        throw new OrderNotSubmittedError("Gate 双向持仓写后核验失败");
      }
    };
    const next = (this.modeSetupTail ?? Promise.resolve()).then(run, run);
    this.modeSetupTail = next.catch(() => {});
    await next;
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

  private assertPreparationFresh(prepared: { contract: string; specRead: GateSpecRead; requestedAt: number; generation: number }): void {
    if (!this.currentSpec(prepared.contract, prepared.specRead))
      throw new OrderNotSubmittedError("Gate contract preparation superseded");
    const age = Date.now() - prepared.requestedAt;
    if (prepared.generation !== this.preparationGeneration || age < 0 || age >= GATE_PREPARATION_MAX_AGE_MS) {
      throw new OrderNotSubmittedError(`Gate 下单准备快照已过期或配置已变更 (age=${age}ms)`);
    }
  }

  async withOrderPreparation<T>(
    params: { contract: string; size: number; price?: number; tif?: string; reduceOnly?: boolean; expectedLeverage?: number },
    submit: () => Promise<T>,
    _finalReads?: "quant" | "cadence",
  ): Promise<T> {
    if (this.preparedSubmission.getStore()) {
      throw new OrderNotSubmittedError("Gate 不允许嵌套调用 withOrderPreparation");
    }
    const tif = String(params.tif || "").trim().toLowerCase();
    if (params.reduceOnly || !["ioc", "gtx", "post_only", "poc"].includes(tif) || !(Number(params.price) > 0) || !Number.isInteger(params.expectedLeverage)) {
      throw new OrderNotSubmittedError("Gate withOrderPreparation 仅支持带限价和明确杠杆的新开仓 IOC/Post-Only 委托");
    }
    await Promise.all([
      exchangeRateLimiter.acquire("gate", "exchangeInfo"),
      exchangeRateLimiter.acquire("gate", "account"),
      exchangeRateLimiter.acquire("gate", "trading"),
    ]);
    const generation = this.preparationGeneration;
    const requestedAt = Date.now();
    let configuration: { hedgeMode: boolean; marginType: "CROSSED" | "ISOLATED"; leverage: number; maxNotionalValue: number };
    let metadata: any;
    const spec = this.getContractInfo(params.contract, true);
    const specRead = this.contractInfoCache.get(params.contract)!;
    try {
      const [cfg, info] = await Promise.all([this.getTradingConfiguration(params.contract, spec), spec]);
      assertGateTradingEnabled(info);
      configuration = cfg;
      metadata = info;
    } catch (error) {
      throw error instanceof OrderNotSubmittedError ? error : new OrderNotSubmittedError(error);
    }
    if (!configuration.hedgeMode || configuration.marginType !== "CROSSED" || configuration.leverage !== params.expectedLeverage) {
      throw new OrderNotSubmittedError(
        `Gate 账户交易配置与预期不符: hedgeMode=${configuration.hedgeMode}, marginType=${configuration.marginType}, leverage=${configuration.leverage}, expected=${params.expectedLeverage}`,
      );
    }
    const prepared = {
      key: this.preparationKey(params),
      contract: params.contract,
      metadata, specRead,
      configuration,
      requestedAt,
      generation,
      consumed: false,
    };
    this.assertPreparationFresh(prepared);
    return this.preparedSubmission.run(prepared, submit);
  }

  /**
   * 设置全仓杠杆：严格遵守 Gate V4 协议（leverage=0 + cross_leverage_limit=N），
   * 双仓模式调用 dual_comp 端点，写后强制读回核验，绝不静默吞错。
   */
  async setLeverage(contract: string, leverage: number): Promise<any> {
    if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) {
      throw new Error(`Gate 杠杆参数无效: ${leverage}`);
    }
    this.preparationGeneration++;
    await this.ensureDualMode();
    const current = await this.getTradingConfiguration(contract).catch(() => null);
    if (current && current.hedgeMode && current.marginType === "CROSSED" && current.leverage === leverage) {
      return { leverage: String(current.leverage), maxNotionalValue: current.maxNotionalValue };
    }
    logger.info(`设置 Gate ${contract} 双仓全仓杠杆为 ${leverage}x`);
    await this.request(
      "POST",
      `/futures/${this.settle}/dual_comp/positions/${encodeURIComponent(contract)}/leverage`,
      { leverage: "0", cross_leverage_limit: String(leverage) },
    );
    const verified = await this.getTradingConfiguration(contract);
    if (!verified.hedgeMode || verified.marginType !== "CROSSED" || verified.leverage !== leverage) {
      throw new Error(
        `Gate 设置杠杆写后核验不符 (${contract}): hedgeMode=${verified.hedgeMode}, marginType=${verified.marginType}, leverage=${verified.leverage}, expected=${leverage}`,
      );
    }
    return {
      leverage: String(verified.leverage),
      maxNotionalValue: verified.maxNotionalValue,
    };
  }

  // ===================== 原生止损 & 原生止盈完整闭环 =====================

  async placeProtectiveStop(contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string): Promise<string> {
    const account = await this.getFuturesAccount();
    const dual = account.inDualMode ?? account.in_dual_mode;
    if (typeof dual !== "boolean") throw new Error("无法确认 Gate 持仓模式，拒绝构建保护单");

    const info = await this.getContractInfo(contract).catch(() => null);
    const alignedPrice = info?.priceTick > 0
      ? alignContractPrice(triggerPrice, info, side === "long" ? "down" : "up")
      : triggerPrice;
    const wiredText = clientOrderId ? encodeGateClientOrderId(clientOrderId) : undefined;

    if (typeof this.futuresApi?.createPriceTriggeredOrder === "function") {
      const result = await scheduleExchangeRequest<any>("trading", () => this.futuresApi.createPriceTriggeredOrder(this.settle, {
        initial: {
          contract, size: 0, price: "0", tif: "ioc", reduceOnly: true,
          ...(wiredText ? { text: wiredText } : {}),
          ...(dual ? { autoSize: side === "long" ? "close_long" : "close_short" } : { close: true }),
        },
        trigger: { strategyType: 0, priceType: 1, price: formatOrderDecimal(alignedPrice), rule: side === "long" ? 2 : 1, expiration: GATE_PRICE_ORDER_EXPIRATION_SEC },
        orderType: side === "long" ? "close-long-position" : "close-short-position",
      }), "gate");
      const raw = result?.response?.data ?? result?.body ?? result;
      return exchangeIdentifier(raw.idString ?? raw.id_string ?? raw.id);
    }

    const raw = await this.request(
      "POST",
      `/futures/${this.settle}/price_orders`,
      undefined,
      {
        initial: {
          contract,
          size: 0,
          price: "0",
          tif: "ioc",
          reduce_only: true,
          ...(wiredText ? { text: wiredText } : {}),
          ...(dual ? { auto_size: side === "long" ? "close_long" : "close_short" } : { close: true }),
        },
        trigger: {
          strategy_type: 0,
          price_type: 1,
          price: formatOrderDecimal(alignedPrice),
          rule: side === "long" ? 2 : 1,
          expiration: GATE_PRICE_ORDER_EXPIRATION_SEC,
        },
        order_type: side === "long" ? "close-long-position" : "close-short-position",
      },
      { contract, protectiveStopContext: true },
    );
    return exchangeIdentifier(raw?.id_string ?? raw?.idString ?? raw?.id);
  }

  async findProtectiveStop(contract: string, side: "long" | "short"): Promise<ProtectiveStopDetails | null> {
    const expectedKind = side === "long" ? "close-long-position" : "close-short-position";
    const expectedRule = side === "long" ? 2 : 1;
    const matches: ProtectiveStopDetails[] = [];
    for (let offset = 0; offset < 2000; offset += 100) {
      const rows = await this.request("GET", `/futures/${this.settle}/price_orders`, {
        status: "open",
        contract,
        limit: 100,
        offset,
      });
      if (!Array.isArray(rows)) throw new Error("Gate 保护单列表格式无效");
      for (const row of rows) {
        const orderType = row.order_type ?? row.orderType;
        const rule = Number(row.trigger?.rule);
        if (orderType !== expectedKind || rule !== expectedRule) continue;
        const id = exchangeIdentifier(row.id_string ?? row.idString ?? row.id);
        const details = gateProtectiveStop(row, contract, id);
        if (details && details.active && details.side === side && details.closeAll) {
          matches.push(details);
        }
      }
      if (rows.length < 100) break;
    }
    if (matches.length > 1) throw new Error("Gate 同方向全仓保护单不唯一");
    return matches[0] ?? null;
  }

  async getProtectiveStopByClientId(contract: string, clientOrderId: string): Promise<ProtectiveStopDetails | null> {
    const expectedWired = encodeGateClientOrderId(clientOrderId);
    const matches: ProtectiveStopDetails[] = [];
    for (const status of ["open", "finished"] as const) {
      for (let offset = 0; offset < 500; offset += 100) {
        const rows = await this.request("GET", `/futures/${this.settle}/price_orders`, {
          status,
          contract,
          limit: 100,
          offset,
        });
        if (!Array.isArray(rows)) throw new Error("Gate 保护单按客户端标识查询格式无效");
        for (const row of rows) {
          const text = String(row?.initial?.text || "");
          if (text === expectedWired || decodeGateClientOrderId(text) === clientOrderId) {
            const id = exchangeIdentifier(row.id_string ?? row.idString ?? row.id);
            const details = gateProtectiveStop(row, contract, id);
            if (details) matches.push(details);
          }
        }
        if (rows.length < 100) break;
      }
      if (matches.length > 0) break;
    }
    if (matches.length > 1) throw new Error("Gate 保护单客户端标识结果不唯一");
    return matches[0] ?? null;
  }

  async isProtectiveStopOpen(contract: string, orderId: string): Promise<boolean> {
    return (await this.getProtectiveStop(contract, orderId))?.active === true;
  }

  async getProtectiveStop(contract: string, orderId: string): Promise<ProtectiveStopDetails | null> {
    const raw = await this.request(
      "GET",
      `/futures/${this.settle}/price_orders/${encodeURIComponent(orderId)}`,
      undefined,
      undefined,
      { contract, lookupId: orderId, allowNotFoundNull: true },
    );
    if (!raw) return null;
    return gateProtectiveStop(raw, contract, orderId);
  }

  async cancelProtectiveStop(contract: string, orderId: string): Promise<void> {
    await this.request(
      "DELETE",
      `/futures/${this.settle}/price_orders/${encodeURIComponent(orderId)}`,
      undefined,
      undefined,
      { contract, lookupId: orderId },
    );
  }

  async getOpenConditionalOrders(contract?: string): Promise<any[]> {
    const out: any[] = [];
    const seen = new Set<string>();
    for (let offset = 0; offset < 5000; offset += 100) {
      const rows = await this.request("GET", `/futures/${this.settle}/price_orders`, {
        status: "open",
        ...(contract ? { contract } : {}),
        limit: 100,
        offset,
      });
      if (!Array.isArray(rows)) throw new Error("Gate 条件单列表格式异常");
      for (const row of rows) {
        const id = exchangeIdentifier(row.id_string ?? row.idString ?? row.id);
        if (seen.has(id)) throw new Error("Gate 条件单分页重复");
        seen.add(id);
        out.push(row);
      }
      if (rows.length < 100) return out;
      if (rows.length > 100) throw new Error("Gate 条件单分页超限");
    }
    throw new Error("Gate 条件单列表不完整");
  }

  async placeNativeTakeProfit(contract: string, side: "long" | "short", triggerPrice: number, clientOrderId?: string): Promise<string> {
    const account = await this.getFuturesAccount();
    const dual = account.inDualMode ?? account.in_dual_mode;
    if (typeof dual !== "boolean") throw new Error("无法确认 Gate 持仓模式，拒绝构建止盈单");
    const info = await this.getContractInfo(contract).catch(() => null);
    const alignedPrice = info?.priceTick > 0
      ? alignContractPrice(triggerPrice, info, side === "long" ? "down" : "up")
      : triggerPrice;
    const wiredText = clientOrderId ? encodeGateClientOrderId(clientOrderId) : undefined;
    // Take-profit triggers upward (rule=1 >=) for long, downward (rule=2 <=) for short.
    const raw = await this.request(
      "POST",
      `/futures/${this.settle}/price_orders`,
      undefined,
      {
        initial: {
          contract,
          size: 0,
          price: "0",
          tif: "ioc",
          reduce_only: true,
          ...(wiredText ? { text: wiredText } : {}),
          ...(dual ? { auto_size: side === "long" ? "close_long" : "close_short" } : { close: true }),
        },
        trigger: {
          strategy_type: 0,
          price_type: 1,
          price: formatOrderDecimal(alignedPrice),
          rule: side === "long" ? 1 : 2,
          expiration: GATE_PRICE_ORDER_EXPIRATION_SEC,
        },
        order_type: side === "long" ? "close-long-position" : "close-short-position",
      },
      { contract },
    );
    return exchangeIdentifier(raw?.id_string ?? raw?.idString ?? raw?.id);
  }

  async findNativeTakeProfit(contract: string, side: "long" | "short"): Promise<{ id: string; contract: string; side: "long" | "short"; triggerPrice: number; active: boolean } | null> {
    const expectedKind = side === "long" ? "close-long-position" : "close-short-position";
    const expectedRule = side === "long" ? 1 : 2;
    const rows = await this.request("GET", `/futures/${this.settle}/price_orders`, {
      status: "open",
      contract,
      limit: 100,
    });
    if (!Array.isArray(rows) || rows.length >= 100 || rows.some(row => row?.initial?.contract !== contract))
      throw new Error("Gate 原生止盈列表不完整或合约不符");
    const matches = rows.filter((row: any) => {
      const kind = row.order_type ?? row.orderType;
      const rule = Number(row.trigger?.rule);
      const size = Number(row.initial?.size ?? row.initial?.amount ?? -1);
      return kind === expectedKind && rule === expectedRule && size === 0;
    });
    if (!matches.length) return null;
    const found = matches[0];
    const tpPrice = Number(found.trigger?.price);
    if (matches.length !== 1 || found.status !== "open" || !Number.isFinite(tpPrice) || tpPrice <= 0)
      throw new Error("Gate 原生止盈单不唯一或参数异常");
    return {
      id: exchangeIdentifier(found.id_string ?? found.idString ?? found.id),
      contract,
      side,
      triggerPrice: tpPrice,
      active: found.status === "open",
    };
  }

  async cancelNativeTakeProfit(contract: string, orderId: string): Promise<void> {
    await this.cancelProtectiveStop(contract, orderId);
  }

  // ===================== 行情与合约元数据 =====================

  async getFuturesMarkPrice(contract: string) {
    const began = Date.now();
    const rows = await this.request("GET", `/futures/${this.settle}/tickers`, { contract });
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error("Gate 标记价响应数量无效");
    return parseMarkPrice("gate", this.isTestnet ? "testnet" : "live", contract, rows[0], began);
  }

  async getFuturesTicker(contract: string, _retries: number = 2) {
    const rows = await this.request("GET", `/futures/${this.settle}/tickers`, { contract });
    if (!Array.isArray(rows) || rows.length === 0) throw new Error(`Gate Ticker 返回为空: ${contract}`);
    const t = rows[0];
    return {
      ...t,
      contract: t.contract || contract,
      last: String(t.last ?? "0"),
      bid: t.highest_bid != null ? String(t.highest_bid) : undefined,
      ask: t.lowest_ask != null ? String(t.lowest_ask) : undefined,
      markPrice: String(t.mark_price ?? "0"),
      indexPrice: String(t.index_price ?? "0"),
      high24h: String(t.high_24h ?? "0"),
      low24h: String(t.low_24h ?? "0"),
      volume24h: String(t.volume_24h_quote ?? t.volume_24h ?? "0"),
      quoteVolume24h: String(t.volume_24h_quote ?? "0"),
      changePercentage: String(t.change_percentage ?? "0"),
      fundingRate: String(t.funding_rate ?? "0"),
    };
  }

  async getFuturesCandles(
    contract: string,
    interval: string = "5m",
    limit: number = 100,
    _retries: number = 2,
    range?: { startTime?: number; endTime?: number },
  ): Promise<any[]> {
    const gateInterval = normalizeGateInterval(interval);
    const query: Record<string, string | number | undefined> = {
      contract,
      interval: gateInterval,
    };
    if (range?.startTime !== undefined) {
      query.from = Math.floor(range.startTime / 1000);
      if (range.endTime !== undefined) query.to = Math.floor(range.endTime / 1000);
    } else {
      query.limit = Math.min(2000, Math.max(1, limit));
      if (range?.endTime !== undefined) query.to = Math.floor(range.endTime / 1000);
    }
    const rows = await this.request("GET", `/futures/${this.settle}/candlesticks`, query);
    if (!Array.isArray(rows)) throw new Error("Gate K线响应格式无效");
    return rows.map((c: any) => ({
      t: Number(c.t),
      o: String(c.o),
      h: String(c.h),
      l: String(c.l),
      c: String(c.c),
      v: String(c.v ?? "0"),
      sum: String(c.sum ?? "0"),
    }));
  }

  async getOrderBook(contract: string, limit: number = 10) {
    const data = await this.request("GET", `/futures/${this.settle}/order_book`, {
      contract,
      limit: Math.min(100, Math.max(1, limit)),
      with_id: true,
    });
    const ts = Number(data?.current ?? data?.update ?? 0);
    return {
      exchangeTimestamp: Number.isFinite(ts) && ts > 0 ? Math.round(ts * 1000) : null,
      asks: Array.isArray(data?.asks) ? data.asks.map((a: any) => ({ p: String(a.p), s: String(a.s) })) : [],
      bids: Array.isArray(data?.bids) ? data.bids.map((b: any) => ({ p: String(b.p), s: String(b.s) })) : [],
    };
  }

  async getFundingRate(contract: string) {
    const rows = await this.request("GET", `/futures/${this.settle}/funding_rate`, { contract, limit: 1 });
    if (!Array.isArray(rows) || rows.length === 0) throw new Error(`Gate 资金费率返回为空: ${contract}`);
    const row = rows[0];
    const rate = observedFundingRate(row.r);
    if (!Number.isFinite(rate)) throw new Error("Gate 资金费率无效");
    return { r: String(row.r), t: Number(row.t) };
  }

  async getFundingRateHistory(contract: string, range?: { startTime?: number; endTime?: number; limit?: number }) {
    return loadSettledFundingRates("gate", contract, range, (params) =>
      this.request("GET", `/futures/${this.settle}/funding_rate`, { contract, ...params }),
    );
  }

  private currentSpec(contract: string, read?: GateSpecRead) {
    if (read?.result.state !== "verified" || this.contractInfoCache.get(contract) !== read) return undefined;
    const { ts, data } = read.result;
    const age = Date.now() - ts;
    if (data.name !== contract || !Number.isFinite(age) || age < 0) {
      read.result = { state: "rejected" };
    } else if (age >= GATE_CONTRACT_INFO_TTL_MS) {
      // Never reuse stale specifications, even if the clock subsequently moves backwards.
      read.result = { state: "expired" };
    } else {
      return data;
    }
    return undefined;
  }

  private clearContractPositions(contract: string) {
    if (this.positionsCache?.data.some(row => row.contract === contract)) this.positionsCache = undefined;
  }

  async getContractInfo(contract: string, bypassCache = false): Promise<any> {
    const prepared = this.preparedSubmission?.getStore();
    if (!bypassCache && prepared && prepared.contract === contract) {
      this.assertPreparationFresh(prepared);
      return structuredClone(prepared.metadata);
    }
    const cached = this.currentSpec(contract, this.contractInfoCache.get(contract));
    if (!bypassCache && cached) return structuredClone(cached);

    const read: GateSpecRead = { result: { state: "pending" } };
    this.contractInfoCache.set(contract, read);
    this.clearContractPositions(contract);
    try {
      const raw = await this.request("GET", `/futures/${this.settle}/contracts/${encodeURIComponent(contract)}`);
      if (this.contractInfoCache.get(contract) !== read) throw new Error("Superseded Gate contract specification");
      const data = verifiedGateContract(raw, contract);
      read.result = { state: "verified", data, ts: Date.now() };
      this.clearContractPositions(contract);
      return structuredClone(data);
    } catch (error) {
      read.result = { state: "rejected" };
      throw error;
    }
  }

  async getAllContracts(): Promise<any[]> {
    const rows = await this.request("GET", `/futures/${this.settle}/contracts`);
    if (!Array.isArray(rows)) throw new Error("Gate 合约列表返回格式异常");
    return rows
      .filter((c: any) => !c.in_delisting && String(c.name || "").endsWith("_USDT"))
      .map((c: any) => normalizeGateContractMetadata(c));
  }

  async getWhitelistRankingTickers(_book: boolean = false): Promise<Record<string, unknown>[]> {
    const rows = await this.request("GET", `/futures/${this.settle}/tickers`);
    if (!Array.isArray(rows)) throw new Error("Gate 全市场行情返回格式异常");
    return rows.map((t: any) => ({
      ...t,
      symbol: String(t.contract || "").replace("_USDT", "USDT"),
      lastPrice: String(t.last ?? "0"),
      priceChangePercent: String(t.change_percentage ?? "0"),
      quoteVolume: String(t.volume_24h_quote ?? "0"),
      bidPrice: String(t.highest_bid ?? "0"),
      askPrice: String(t.lowest_ask ?? "0"),
    }));
  }

  // ===================== 账户、持仓与订单 =====================

  async getFuturesAccount(_retries: number = 2): Promise<any> {
    const raw = await this.request("GET", `/futures/${this.settle}/accounts`);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Gate 账户响应格式异常");
    const totalNum = exchangeDecimal(raw.total, "Gate 账户总余额");
    const uplSnake = optionalExchangeDecimal(raw.unrealised_pnl, "Gate 账户未实现盈亏");
    const uplCamel = optionalExchangeDecimal(raw.unrealisedPnl, "Gate 账户未实现盈亏");
    const unrealisedNum = uplSnake ?? uplCamel ?? exchangeDecimal(raw.unrealised_pnl ?? raw.unrealisedPnl, "Gate 账户未实现盈亏");
    const posMarginSnake = optionalExchangeDecimal(raw.position_margin, "Gate 账户持仓保证金", { nonNegative: true });
    const posMarginCamel = optionalExchangeDecimal(raw.positionMargin, "Gate 账户持仓保证金", { nonNegative: true });
    const orderMarginSnake = optionalExchangeDecimal(raw.order_margin, "Gate 账户挂单保证金", { nonNegative: true });
    const orderMarginCamel = optionalExchangeDecimal(raw.orderMargin, "Gate 账户挂单保证金", { nonNegative: true });
    const crossMarginBalSnake = optionalExchangeDecimal(raw.cross_margin_balance, "Gate 账户全仓权益");
    const crossMarginBalCamel = optionalExchangeDecimal(raw.crossMarginBalance, "Gate 账户全仓权益");
    const crossMarginBalNum = crossMarginBalSnake ?? crossMarginBalCamel;
    if (crossMarginBalNum !== undefined && crossMarginBalNum <= 0 && totalNum + unrealisedNum > 0) {
      throw new Error("Gate 账户全仓权益与余额不一致，禁止回退伪造正权益");
    }
    let availableNum: number;
    try { availableNum = exchangeDecimal(raw.available, "Gate 账户可用余额"); }
    catch (error) {
      if (!Number.isFinite(totalNum + unrealisedNum)) throw error;
      throw new UnavailableMarginError("Gate 账户可用余额不可核验", totalNum, unrealisedNum);
    }
    const positionMarginNum = posMarginSnake ?? posMarginCamel ?? 0;
    const orderMarginNum = orderMarginSnake ?? orderMarginCamel ?? 0;
    const inDualMode = Boolean(raw.in_dual_mode ?? raw.inDualMode);
    return {
      ...raw,
      currency: String(raw.currency || "USDT"),
      total: String(totalNum),
      available: String(availableNum),
      positionMargin: String(positionMarginNum),
      orderMargin: String(orderMarginNum),
      unrealisedPnl: String(unrealisedNum),
      inDualMode,
      in_dual_mode: inDualMode,
      dashboardBalance: {
        walletBalanceUsdt: totalNum,
        equityCurrency: "USDT" as const,
      },
    };
  }

  async getPositions(_retries: number = 2, options?: { forceRefresh?: boolean }): Promise<ExchangePosition[]> {
    const forceRefresh = options?.forceRefresh === true;
    const current = (snapshot: GatePositionSnapshot) => {
      const age = Date.now() - snapshot.ts;
      return snapshot === this.positionsCache && snapshot === this.positionsLatestOutcome &&
        snapshot.revision === (this.positionsRevision ?? 0) && snapshot.seq === this.positionsReadSequence &&
        age >= 0 && age < (this.positionsCacheTtlMs ?? 1500) && Date.now() < snapshot.specDeadline;
    };
    // Check after each caller's final await. A write or refresh may have intervened since publication.
    const deliver = (snapshot: GatePositionSnapshot) => {
      if (!current(snapshot)) {
        const readSuperseded = snapshot.revision === (this.positionsRevision ?? 0) &&
          snapshot.seq < (this.positionsReadSequence ?? 0);
        throw new PositionSnapshotInvalidatedError(
          "Gate 持仓快照在返回前已失效或过期，需重新核验持仓",
          readSuperseded ? "read_superseded" : "write_or_stale",
        );
      }
      return snapshot.data.map(row => ({ ...row }));
    };
    const cached = this.positionsCache;
    if (!forceRefresh && cached && current(cached)) return deliver(await cached);
    if (!forceRefresh && this.positionsInFlight) return deliver(await this.positionsInFlight);
    const revision = this.positionsRevision ?? 0;
    const sequence = (this.positionsReadSequence = (this.positionsReadSequence ?? 0) + 1);
    this.positionsCache = undefined;

    const task = (async () => {
      let activePositions: any[];
      let specDeadline = Infinity;
      try {
        let rows: any[];
        if (typeof this.futuresApi?.listPositions === "function") {
          const result = await scheduleExchangeRequest<any>("account", () => this.futuresApi.listPositions(this.settle), "gate");
          rows = result?.response?.data ?? result?.body ?? result;
        } else {
          rows = await this.request("GET", `/futures/${this.settle}/positions`, { holding: true });
        }
        if (!Array.isArray(rows)) throw new Error("Gate 持仓响应格式异常，无法确认账户仓位");

        const expectedSuffix = `_${this.settle.toUpperCase()}`;
        const validatedRows: Array<{
          raw: any;
          contract: string;
          sizeNum: number;
          leverageNum: number | undefined;
          crossLimitNum: number | undefined;
        }> = [];
        for (const p of rows) {
          if (!p || typeof p !== "object" || Array.isArray(p)) {
            throw new Error("Gate 持仓快照包含无效记录，无法确认账户仓位");
          }
          const contract = p.contract;
          if (
            typeof contract !== "string" ||
            /[a-z]/.test(contract) ||
            !GATE_CONTRACT_PATTERN.test(contract) ||
            !contract.endsWith(expectedSuffix)
          ) {
            throw new Error("Gate 持仓合约无效，不能当作空仓");
          }
          const sizeNum = exchangeDecimal(p.size, "Gate 持仓数量");
          if (p.mode !== undefined) {
            if (typeof p.mode !== "string" || !GATE_POSITION_MODES.has(p.mode)) {
              throw new Error("Gate 持仓方向模式无效，不能当作空仓");
            }
            if ((p.mode === "dual_long" && sizeNum < 0) || (p.mode === "dual_short" && sizeNum > 0)) {
              throw new Error("Gate 双向持仓方向与数量符号不一致，不能当作空仓");
            }
          }
          const leverageNum = optionalExchangeDecimal(p.leverage, "Gate 持仓杠杆", { nonNegative: true });
          const crossLimitSnake = optionalExchangeDecimal(p.cross_leverage_limit, "Gate 持仓全仓杠杆上限", { nonNegative: true });
          const crossLimitCamel = optionalExchangeDecimal(p.crossLeverageLimit, "Gate 持仓全仓杠杆上限", { nonNegative: true });
          optionalExchangeDecimal(p.entry_price, "Gate 持仓开仓均价");
          optionalExchangeDecimal(p.entryPrice, "Gate 持仓开仓均价");
          optionalExchangeDecimal(p.mark_price, "Gate 持仓标记价格");
          optionalExchangeDecimal(p.markPrice, "Gate 持仓标记价格");
          optionalExchangeDecimal(p.liq_price, "Gate 持仓强平价格");
          optionalExchangeDecimal(p.liqPrice, "Gate 持仓强平价格");
          optionalExchangeDecimal(p.unrealised_pnl, "Gate 持仓未实现盈亏");
          optionalExchangeDecimal(p.unrealisedPnl, "Gate 持仓未实现盈亏");
          optionalExchangeDecimal(p.margin, "Gate 持仓保证金");
          validatedRows.push({
            raw: p,
            contract,
            sizeNum,
            leverageNum,
            crossLimitNum: crossLimitSnake ?? crossLimitCamel,
          });
        }

        const valuationTime = Date.now();
        activePositions = validatedRows
          .filter(({ sizeNum }) => sizeNum !== 0)
          .map(({ raw: p, contract, sizeNum, leverageNum, crossLimitNum }) => {
            const cached = this.contractInfoCache?.get(contract);
            const info = this.currentSpec(contract, cached);
            if (cached?.result.state === "verified") {
              specDeadline = Math.min(specDeadline, cached.result.ts + GATE_CONTRACT_INFO_TTL_MS);
            }
            const rawLev = leverageNum ?? 0;
            const crossLimit = crossLimitNum ?? 0;
            const effectiveLev = rawLev === 0 && crossLimit > 0 ? crossLimit : (rawLev > 0 ? rawLev : 1);
            const mode = String(p.mode || "");
            const positionSide =
              mode === "dual_long"
                ? "LONG"
                : mode === "dual_short"
                  ? "SHORT"
                  : sizeNum > 0
                    ? "LONG"
                    : "SHORT";
            const entryPrice = String(p.entry_price ?? p.entryPrice ?? "0") || "0";
            const markPrice = optionalExchangeDecimal(p.mark_price ?? p.markPrice, "Gate mark price");
            const exposure = positionExposure("gate", sizeNum, p, info);
            // Only a naturally expired spec may be ignored for a new, independently priced row.
            if (cached && !info && cached.result.state !== "expired") exposure.invalid = true;
            bindGateExposure(exposure, () =>
              this.contractInfoCache?.get(contract) === cached && (!cached || this.currentSpec(contract, cached) === info)
              && revision === (this.positionsRevision ?? 0) && sequence === this.positionsReadSequence
              && Date.now() >= valuationTime && Date.now() - valuationTime < (this.positionsCacheTtlMs ?? 1500));
            const liqPrice = String(p.liq_price ?? p.liqPrice ?? "0") || "0";
            const unrealisedPnl = String(p.unrealised_pnl ?? p.unrealisedPnl ?? "0") || "0";
            const margin = String(p.margin ?? "0") || "0";
            return {
              ...p,
              contract,
              exposure,
              size: String(sizeNum),
              positionSide,
              leverage: String(effectiveLev),
              entryPrice,
              markPrice: markPrice === undefined ? undefined : String(p.mark_price ?? p.markPrice),
              liqPrice,
              liq_price: liqPrice,
              unrealisedPnl,
              margin,
            };
          });
      } catch (error) {
        if (
          !(error instanceof PositionSnapshotInvalidatedError) &&
          revision === (this.positionsRevision ?? 0) &&
          sequence >= (this.positionsLatestOutcome?.seq ?? 0)
        ) {
          this.positionsCache = undefined;
          this.positionsLatestOutcome = { seq: sequence, revision, ok: false, error };
        }
        throw error;
      }

      const currentRevision = this.positionsRevision ?? 0;
      const currentSeq = this.positionsReadSequence ?? 0;
      const latest = this.positionsLatestOutcome;
      if (revision !== currentRevision || sequence < currentSeq) {
        if (latest && latest.seq > sequence && !latest.ok) {
          if (latest.error instanceof ExchangeReadUnavailableError) {
            throw new ExchangeReadUnavailableError(`Gate 更新的持仓查询不可用，旧快照已作废: ${latest.error.message}`);
          }
          const reason = latest.error instanceof Error ? latest.error.message : String(latest.error);
          throw new Error(`Gate 更新的持仓快照校验失败，旧快照已失效不可用: ${reason}`);
        }
        if (!forceRefresh && latest?.ok && latest.seq > sequence && current(latest)) return latest;
        const readSuperseded = revision === currentRevision && sequence < currentSeq;
        throw new PositionSnapshotInvalidatedError(
          "Gate 持仓旧读期间已失效或更新快照未就绪/已过期，旧快照已作废，需重新核验持仓",
          readSuperseded ? "read_superseded" : "write_or_stale",
        );
      }

      const snapshot: GatePositionSnapshot = { seq: sequence, revision, ok: true, data: activePositions, ts: Date.now(), specDeadline };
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

  private normalizeOrder(raw: any): any {
    const id = exchangeIdentifier(raw?.id_string ?? raw?.idString ?? raw?.id);
    const size = Number(raw?.size ?? 0);
    const left = Number(raw?.left ?? 0);
    const filled = Math.max(0, Math.abs(size) - Math.abs(left));
    let status = String(raw?.status || "open");
    const finishAs = String(raw?.finish_as ?? raw?.finishAs ?? "");
    if (status === "finished") {
      status = finishAs === "filled" ? "finished" : finishAs === "cancelled" || finishAs === "poc" || finishAs === "ioc" || finishAs === "fok" ? (filled > 0 && Math.abs(left) === 0 ? "finished" : "cancelled") : "finished";
    }
    const autoSize = raw?.auto_size ?? raw?.autoSize;
    const isReduceOnly = Boolean(raw?.is_reduce_only ?? raw?.isReduceOnly ?? raw?.reduce_only ?? raw?.reduceOnly ?? raw?.is_close ?? raw?.isClose);
    const positionSide =
      autoSize === "close_long"
        ? "LONG"
        : autoSize === "close_short"
          ? "SHORT"
          : isReduceOnly
            ? (size > 0 ? "SHORT" : "LONG")
            : (size > 0 ? "LONG" : "SHORT");
    const tifRaw = String(raw?.tif || "gtc").toLowerCase();
    return {
      ...raw,
      id,
      clientOrderId: decodeGateClientOrderId(raw?.text),
      contract: String(raw?.contract || ""),
      positionSide,
      size: String(raw?.size ?? "0"),
      left: String(raw?.left ?? "0"),
      filled: String(filled),
      price: String(raw?.price ?? "0"),
      fill_price: String(raw?.fill_price ?? raw?.fillPrice ?? "0"),
      status,
      tif: tifRaw === "poc" ? "GTX" : tifRaw.toUpperCase(),
      is_reduce_only: isReduceOnly,
      reduceOnly: isReduceOnly,
      create_time: Number(raw?.create_time ?? raw?.createTime ?? 0),
      finish_time: raw?.finish_time !== undefined ? Number(raw.finish_time) : (raw?.finishTime !== undefined ? Number(raw.finishTime) : undefined),
    };
  }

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
    const isCloseAllByAutoSize = params.size === 0 && Boolean(params.reduceOnly) && (params.autoSize === "close_long" || params.autoSize === "close_short");
    if (!isCloseAllByAutoSize && (params.size === 0 || !Number.isFinite(params.size))) {
      throw new OrderNotSubmittedError(`Invalid Gate order size: ${params.size}`);
    }
    if (params.price !== undefined && (!Number.isFinite(params.price) || params.price < 0)) {
      throw new OrderNotSubmittedError(`Invalid Gate order price: ${params.price}`);
    }

    const prepared = this.preparedSubmission?.getStore();
    let contractInfo: any;
    let effectiveBeforeSend = params.beforeSend;
    try {
      if (prepared) {
        if (prepared.consumed || prepared.key !== this.preparationKey(params)) {
          throw new OrderNotSubmittedError("Gate 下单参数与 withOrderPreparation 准备快照不匹配或已被消费");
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
        if (!params.reduceOnly && !this.futuresApi?.createFuturesOrder) {
          await this.assertTradingInstrumentAvailable(params.contract);
          await this.ensureDualMode();
          if (params.expectedLeverage !== undefined) {
            const cfg = await this.getTradingConfiguration(params.contract);
            if (!cfg.hedgeMode || cfg.marginType !== "CROSSED" || cfg.leverage !== params.expectedLeverage) {
              throw new OrderNotSubmittedError(
                `Gate 下单前交易配置校验失败: hedgeMode=${cfg.hedgeMode}, marginType=${cfg.marginType}, leverage=${cfg.leverage}, expected=${params.expectedLeverage}`,
              );
            }
          }
        }
        contractInfo = await this.getContractInfo(params.contract);
      }
    } catch (preErr) {
      throw preErr instanceof OrderNotSubmittedError ? preErr : new OrderNotSubmittedError(preErr);
    }

    const isMarketOrder = !params.price || params.price <= 0;
    let normalizedSize = 0;
    if (!isCloseAllByAutoSize) {
      const lotSize = contractNumber(contractInfo.lotSize);
      const minSize = contractNumber(contractInfo.orderSizeMin);
      const maxSize = contractNumber(isMarketOrder ? (contractInfo.marketOrderSizeMax ?? contractInfo.orderSizeMax) : contractInfo.orderSizeMax);
      if (!Number.isFinite(lotSize) || lotSize <= 0 || !Number.isFinite(minSize) || minSize <= 0 || !Number.isFinite(maxSize) || maxSize < minSize) {
        throw new OrderNotSubmittedError("Gate 合约数量步长、最小数量或订单类型上限无效");
      }
      const absSize = floorOrderQuantity(Math.abs(params.size), lotSize, maxSize);
      if (!Number.isFinite(absSize) || absSize <= 0) {
        throw new OrderNotSubmittedError(`Gate 下单数量低于最小步长: raw=${params.size}, lotSize=${lotSize}`);
      }
      if (!params.reduceOnly && absSize < minSize) {
        throw new OrderNotSubmittedError("Gate 下单数量低于最小值；不能自动增量突破批准预算");
      }
      normalizedSize = params.size > 0 ? absSize : -absSize;
    }

    const rawTif = String(params.tif || "").trim().toLowerCase();
    let gateTif: "gtc" | "ioc" | "poc" | "fok";
    if (isMarketOrder) {
      gateTif = rawTif === "fok" ? "fok" : "ioc";
    } else if (rawTif === "gtx" || rawTif === "post_only" || rawTif === "poc") {
      gateTif = "poc";
    } else if (rawTif === "ioc" || rawTif === "fok") {
      gateTif = rawTif;
    } else {
      gateTif = "gtc";
    }

    let wiredPrice = "0";
    if (!isMarketOrder && params.price) {
      try {
        const alignDir = normalizedSize > 0 ? "down" : "up";
        wiredPrice = formatOrderDecimal(
          contractInfo.priceTick > 0 ? alignContractPrice(params.price, contractInfo, alignDir) : params.price,
        );
      } catch (err) {
        throw new OrderNotSubmittedError(err);
      }
    }

    let wiredText: string | undefined;
    if (params.clientOrderId) {
      try {
        wiredText = encodeGateClientOrderId(params.clientOrderId);
      } catch (err) {
        throw new OrderNotSubmittedError(err);
      }
    }

    if (typeof this.futuresApi?.createFuturesOrder === "function") {
      this.invalidatePositionsCache();
      try {
        const stubOrder: Record<string, any> = {
          contract: params.contract,
          size: formatOrderDecimal(normalizedSize),
          price: wiredPrice,
          tif: gateTif,
          ...(params.reduceOnly ? { reduceOnly: true } : {}),
          ...(params.autoSize ? { autoSize: params.autoSize } : {}),
          ...(wiredText ? { text: wiredText } : {}),
        };
        const res = await scheduleExchangeRequest<any>("trading", async () => {
          await checkOrderBeforeSend(effectiveBeforeSend);
          return this.futuresApi.createFuturesOrder(this.settle, stubOrder);
        }, "gate");
        const raw = res?.response?.data ?? res?.body ?? res;
        return this.normalizeOrder(raw);
      } finally {
        this.invalidatePositionsCache();
      }
    }

    const body: Record<string, unknown> = {
      contract: params.contract,
      size: isCloseAllByAutoSize ? 0 : (Number.isInteger(normalizedSize) ? normalizedSize : formatOrderDecimal(normalizedSize)),
      price: wiredPrice,
      tif: gateTif,
      ...(params.reduceOnly ? { reduce_only: true } : {}),
      ...(params.autoSize ? { auto_size: params.autoSize } : {}),
      ...(wiredText ? { text: wiredText } : {}),
    };

    logger.info("Gate 下单请求:", { contract: params.contract, body });
    this.invalidatePositionsCache();
    try {
      const raw = await this.request("POST", `/futures/${this.settle}/orders`, undefined, body, {
        beforeSend: effectiveBeforeSend,
        contract: params.contract,
      });
      return this.normalizeOrder(raw);
    } finally {
      this.invalidatePositionsCache();
    }
  }

  async getOrder(orderId: string, contract?: string): Promise<any> {
    const raw = await this.request(
      "GET",
      `/futures/${this.settle}/orders/${encodeURIComponent(orderId)}`,
      undefined,
      undefined,
      { contract: contract || "", lookupId: orderId },
    );
    return this.normalizeOrder(raw);
  }

  async getOrderByClientId(clientOrderId: string, contract: string): Promise<any> {
    const wired = encodeGateClientOrderId(clientOrderId);
    const raw = await this.request(
      "GET",
      `/futures/${this.settle}/orders/${encodeURIComponent(wired)}`,
      undefined,
      undefined,
      { contract, lookupId: clientOrderId },
    );
    const normalized = this.normalizeOrder(raw);
    if (normalized.contract && normalized.contract !== contract) {
      throw new Error(`Gate 客户端订单标识合约不匹配: expected=${contract}, actual=${normalized.contract}`);
    }
    return normalized;
  }

  async cancelOrder(orderId: string, contract?: string): Promise<any> {
    const raw = await this.request(
      "DELETE",
      `/futures/${this.settle}/orders/${encodeURIComponent(orderId)}`,
      undefined,
      undefined,
      { contract: contract || "", lookupId: orderId },
    );
    return {
      id: exchangeIdentifier(raw?.id_string ?? raw?.idString ?? raw?.id ?? orderId),
      status: "cancelled",
    };
  }

  async getOpenOrders(contract?: string): Promise<any[]> {
    const rows = await this.request("GET", `/futures/${this.settle}/orders`, {
      status: "open",
      ...(contract ? { contract } : {}),
      limit: 100,
    });
    if (!Array.isArray(rows)) throw new Error("Gate 挂单列表返回格式异常");
    return rows.map((row: any) => this.normalizeOrder(row));
  }

  async getPendingOrderRisk() {
    return gatePendingOrderRisk(async (conditional, params) => {
      if (conditional) {
        return this.request("GET", `/futures/${this.settle}/price_orders`, {
          status: "open",
          limit: params.limit,
          offset: params.offset,
        });
      }
      return this.request("GET", `/futures/${this.settle}/orders`, {
        status: "open",
        limit: params.limit,
        offset: params.offset,
      });
    });
  }

  // ===================== 成交、资金费、仓位历史与衍生品统计 =====================

  async getMyTrades(contract?: string, limit: number = 10): Promise<any[]> {
    const rows = await this.request("GET", `/futures/${this.settle}/my_trades`, {
      ...(contract ? { contract } : {}),
      limit: Math.min(100, Math.max(1, limit)),
    });
    if (!Array.isArray(rows)) return [];
    return rows.map((t: any) => ({
      ...t,
      id: exchangeIdentifier(t.id ?? t.trade_id),
      order_id: exchangeIdentifier(t.order_id),
      contract: String(t.contract || contract || ""),
      size: String(t.size ?? "0"),
      price: String(t.price ?? "0"),
      fee: String(t.fee ?? "0"),
      time: Number(t.create_time ?? 0),
    }));
  }

  async getExecutionFills(contract: string, range: ExecutionFillRange) {
    return gateExecutionFills(contract, range, (params) =>
      this.request("GET", `/futures/${this.settle}/my_trades_timerange`, {
        contract: params.contract,
        from: params.from,
        to: params.to,
        limit: params.limit,
        offset: params.offset,
      }),
    );
  }

  async getFundingPayments(range: ExecutionFillRange) {
    return gateFundingPayments(range, (params) =>
      this.request("GET", `/futures/${this.settle}/account_book`, {
        from: params.from,
        to: params.to,
        type: params.type,
        limit: params.limit,
        offset: params.offset,
      }),
    );
  }

  /**
   * 使用 Gate V4 正确的用户平仓历史接口 GET /futures/usdt/position_close
   * （彻底修复历史版本误调 listLiquidatedOrders 市场强平记录的 Bug）
   */
  async getPositionHistory(contract?: string, limit: number = 100, offset: number = 0): Promise<any[]> {
    const rows = await this.request("GET", `/futures/${this.settle}/position_close`, {
      ...(contract ? { contract } : {}),
      limit: Math.min(1000, Math.max(1, limit)),
      offset: Math.max(0, offset),
    });
    if (!Array.isArray(rows)) return [];
    return rows.map((p: any) => ({
      ...p,
      contract: String(p.contract || contract || ""),
      side: p.side,
      size: String(p.side === "short" ? -Math.abs(Number(p.max_size ?? 0)) : Math.abs(Number(p.max_size ?? 0))),
      price: String(p.short_price ?? p.long_price ?? "0"),
      pnl: String(p.pnl ?? "0"),
      fee: String(p.pnl_fee ?? "0"),
      fundingPnl: String(p.pnl_fund ?? "0"),
      close_time: Number(p.time ?? 0),
    }));
  }

  async getSettlementHistory(contract?: string, limit: number = 100, offset: number = 0): Promise<any[]> {
    const rows = await this.request("GET", `/futures/${this.settle}/account_book`, {
      ...(contract ? { contract } : {}),
      limit: Math.min(1000, Math.max(1, limit)),
      offset: Math.max(0, offset),
    });
    return Array.isArray(rows) ? rows : [];
  }

  async getOrderHistory(contract?: string, limit: number = 10): Promise<any[]> {
    const rows = await this.request("GET", `/futures/${this.settle}/orders`, {
      status: "finished",
      ...(contract ? { contract } : {}),
      limit: Math.min(100, Math.max(1, limit)),
    });
    if (!Array.isArray(rows)) return [];
    return rows.map((o: any) => this.normalizeOrder(o));
  }

  async getFeeRates(contract: string): Promise<{ maker: number; taker: number }> {
    const now = Date.now();
    const cached = this.feeCache.get(contract);
    if (cached && now - cached.ts < 60_000) {
      return { maker: cached.maker, taker: cached.taker };
    }
    try {
      const raw = await this.request("GET", `/futures/${this.settle}/fee`, { contract });
      const entry = raw?.[contract] ?? raw;
      const maker = Number(entry?.maker_fee ?? entry?.makerFee);
      const taker = Number(entry?.taker_fee ?? entry?.takerFee);
      if (Number.isFinite(maker) && Number.isFinite(taker)) {
        this.feeCache.set(contract, { maker, taker, ts: now });
        return { maker, taker };
      }
    } catch (err) {
      logger.warn(`Gate 查询费率失败 (${contract})，使用默认费率回退: ${String(err)}`);
    }
    const fallback = { maker: 0.0002, taker: 0.0005 };
    this.feeCache.set(contract, { ...fallback, ts: now });
    return fallback;
  }

  async getOpenInterest(contract: string): Promise<{ openInterest: number; timestamp?: number }> {
    try {
      const [stats, info] = await Promise.all([
        this.request("GET", `/futures/${this.settle}/contract_stats`, { contract, limit: 1 }),
        this.getContractInfo(contract).catch(() => null),
      ]);
      const latest = Array.isArray(stats) ? stats[stats.length - 1] : null;
      if (latest) {
        const oiContracts = Number(latest.open_interest ?? 0);
        const mult = Number(info?.quantoMultiplier || 1);
        const openInterest = Number.isFinite(oiContracts) && oiContracts > 0 ? oiContracts * mult : 0;
        return { openInterest, timestamp: Number(latest.time || 0) * 1000 || Date.now() };
      }
    } catch (err) {
      logger.warn(`Gate 获取 ${contract} OI 失败: ${String(err)}`);
    }
    return { openInterest: 0, timestamp: Date.now() };
  }

  private async readContractStats(ccy: string, period = "5m", begin?: number, limit = 24): Promise<any[]> {
    const contract = ccy.endsWith("_USDT") ? ccy : `${ccy.toUpperCase()}_USDT`;
    const rows = await this.request("GET", `/futures/${this.settle}/contract_stats`, {
      contract,
      interval: normalizeGateStatsInterval(period),
      ...(begin ? { from: Math.floor(begin / 1000) } : {}),
      limit: Math.min(100, Math.max(1, limit)),
    });
    return Array.isArray(rows) ? rows : [];
  }

  async getLongShortAccountRatio(ccy: string, period: string = "5m", begin?: number, _end?: number, limit?: number): Promise<any[]> {
    try {
      const rows = await this.readContractStats(ccy, period, begin, limit ?? 24);
      return rows
        .map((r: any) => {
          const ratio = Number(r.lsr_account ?? 0);
          if (!Number.isFinite(ratio) || ratio <= 0) return null;
          return {
            ts: Number(r.time) * 1000,
            longRatio: ratio / (1 + ratio),
            shortRatio: 1 / (1 + ratio),
            ratio,
          };
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  async getLongShortPositionRatio(ccy: string, period: string = "5m", begin?: number, _end?: number, limit?: number): Promise<any[]> {
    try {
      const rows = await this.readContractStats(ccy, period, begin, limit ?? 24);
      return rows
        .map((r: any) => {
          const ratio = Number(r.top_lsr_size ?? r.top_lsr_account ?? r.lsr_account ?? 0);
          if (!Number.isFinite(ratio) || ratio <= 0) return null;
          return {
            ts: Number(r.time) * 1000,
            longRatio: ratio / (1 + ratio),
            shortRatio: 1 / (1 + ratio),
            ratio,
          };
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  async getTakerVolume(ccy: string, _instType?: string, period: string = "5m", begin?: number, _end?: number): Promise<any[]> {
    try {
      const rows = await this.readContractStats(ccy, period, begin, 24);
      return rows
        .map((r: any) => {
          const ratio = Number(r.lsr_taker ?? 0);
          if (!Number.isFinite(ratio) || ratio <= 0) return null;
          return {
            ts: Number(r.time) * 1000,
            buyVol: ratio,
            sellVol: 1,
            buySellRatio: ratio,
          };
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  // ===================== 便捷开平仓辅助方法 =====================

  async openLong(contract: string, size: number, leverage: number = RISK_PARAMS.MAX_LEVERAGE, price?: number) {
    await this.setLeverage(contract, leverage);
    return this.placeOrder({ contract, size: Math.abs(size), price, expectedLeverage: leverage });
  }

  async openShort(contract: string, size: number, leverage: number = RISK_PARAMS.MAX_LEVERAGE, price?: number) {
    await this.setLeverage(contract, leverage);
    return this.placeOrder({ contract, size: -Math.abs(size), price, expectedLeverage: leverage });
  }

  async closeLong(contract: string, size?: number) {
    const positions = await this.getPositions(2, { forceRefresh: true });
    const pos = positions.find((p: any) => p.contract === contract && Number(p.size) > 0);
    if (!pos) throw new Error(`No long position found for ${contract}`);
    const closeSize = size ? -Math.abs(size) : -Math.abs(Number(pos.size));
    return this.placeOrder({ contract, size: closeSize, reduceOnly: true });
  }

  async closeShort(contract: string, size?: number) {
    const positions = await this.getPositions(2, { forceRefresh: true });
    const pos = positions.find((p: any) => p.contract === contract && Number(p.size) < 0);
    if (!pos) throw new Error(`No short position found for ${contract}`);
    const closeSize = size ? Math.abs(size) : Math.abs(Number(pos.size));
    return this.placeOrder({ contract, size: closeSize, reduceOnly: true });
  }
}

let gateClientInstance: GateClient | null = null;

export function createGateClient(): GateClient {
  if (gateClientInstance) return gateClientInstance;
  const apiKey = process.env.GATE_API_KEY;
  const apiSecret = process.env.GATE_API_SECRET;
  if (!apiKey || !apiSecret) {
    throw new Error("GATE_API_KEY 和 GATE_API_SECRET 必须在环境变量中设置");
  }
  gateClientInstance = new GateClient(apiKey, apiSecret);
  return gateClientInstance;
}
