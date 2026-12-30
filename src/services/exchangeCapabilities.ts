import { randomBytes } from "node:crypto";

export type SupportedExchange = "binance" | "okx" | "gate";

export interface ExchangeCapabilities {
  readonly exchange: SupportedExchange;
  /** Order/position/book quantity unit: Binance uses base asset; OKX and Gate use contracts (multiplied by quantoMultiplier). */
  readonly quantityUnit: "base" | "contracts";
  /** Supports dual-side hedge + cross margin mode required by multi-cycle logical position profiles. */
  readonly supportsHedgeCrossMode: boolean;
  /** Supports Post-Only passive maker limit orders (Binance GTX / OKX post_only / Gate poc). */
  readonly supportsPostOnly: boolean;
  /** Supports protected IOC / FOK bounded limit entry orders. */
  readonly supportsProtectedIoc: boolean;
  /** Supports withOrderPreparation atomic pre-submit snapshot & rate reservation. */
  readonly supportsOrderPreparation: boolean;
  /** Supports immediate terminal execution receipt from placeOrder response (e.g. Binance newOrderRespType=RESULT). */
  readonly supportsImmediateOrderReceipt: boolean;
  /** Supports exchange-native protective stop lifecycle & open conditional order reconciliation. */
  readonly supportsNativeStop: boolean;
  /** Supports atomic in-place trigger price amendment on active protective stops (OKX amend-algos). */
  readonly supportsNativeStopAmend: boolean;
  /** Supports exchange-native full-position take-profit conditional orders. */
  readonly supportsNativeTakeProfit: boolean;
  /** Supports private user data WebSocket stream for sub-second sync. */
  readonly supportsUserDataStream: boolean;
  /** Supports exchange-level position funding reconciliation. */
  readonly supportsPositionFundingAudit: boolean;
  /** Supports Binance TradFi US Equity USDT perpetual contracts. */
  readonly supportsTradFiEquityPerp: boolean;
  /** Supports Binance Multi-Assets single-USDT principal risk ledger. */
  readonly supportsUsdtPrincipalRiskLedger: boolean;
  /** Max clientOrderId payload length (excluding Gate's 't-' wire prefix). */
  readonly maxClientOrderIdLength: number;
  /** Whether clientOrderId permits underscores (OKX forbids underscores). */
  readonly clientOrderIdAllowsUnderscore: boolean;
  /** Supports single-request bulk funding rate snapshot for all perpetuals. */
  readonly supportsBulkFundingRate: boolean;
  /** Supports single-request bulk open interest snapshot for all perpetuals. */
  readonly supportsBulkOpenInterest: boolean;
  /** Public REST requests consume a shared 60-second weight budget. */
  readonly usesPublicWeightBudget: boolean;
  /** Supports contract listing timestamp metadata for new-listing rankings. */
  readonly supportsListingTimestamp: boolean;
}

const CAPABILITIES_BY_EXCHANGE: Record<SupportedExchange, ExchangeCapabilities> = {
  binance: Object.freeze({
    exchange: "binance",
    quantityUnit: "base",
    supportsHedgeCrossMode: true,
    supportsPostOnly: true,
    supportsProtectedIoc: true,
    supportsOrderPreparation: true,
    supportsImmediateOrderReceipt: true,
    supportsNativeStop: true,
    supportsNativeStopAmend: false,
    supportsNativeTakeProfit: true,
    supportsUserDataStream: true,
    supportsPositionFundingAudit: true,
    supportsTradFiEquityPerp: true,
    supportsUsdtPrincipalRiskLedger: true,
    maxClientOrderIdLength: 36,
    clientOrderIdAllowsUnderscore: true,
    supportsBulkFundingRate: true,
    supportsBulkOpenInterest: false,
    usesPublicWeightBudget: true,
    supportsListingTimestamp: true,
  }),
  okx: Object.freeze({
    exchange: "okx",
    quantityUnit: "contracts",
    supportsHedgeCrossMode: true,
    supportsPostOnly: true,
    supportsProtectedIoc: true,
    supportsOrderPreparation: true,
    supportsImmediateOrderReceipt: false,
    supportsNativeStop: true,
    supportsNativeStopAmend: true,
    supportsNativeTakeProfit: true,
    supportsUserDataStream: true,
    supportsPositionFundingAudit: true,
    supportsTradFiEquityPerp: false,
    supportsUsdtPrincipalRiskLedger: false,
    maxClientOrderIdLength: 32,
    clientOrderIdAllowsUnderscore: false,
    supportsBulkFundingRate: true,
    supportsBulkOpenInterest: true,
    usesPublicWeightBudget: false,
    supportsListingTimestamp: true,
  }),
  gate: Object.freeze({
    exchange: "gate",
    quantityUnit: "contracts",
    supportsHedgeCrossMode: true,
    supportsPostOnly: true,
    supportsProtectedIoc: true,
    supportsOrderPreparation: true,
    supportsImmediateOrderReceipt: false,
    supportsNativeStop: true,
    supportsNativeStopAmend: false,
    supportsNativeTakeProfit: true,
    supportsUserDataStream: true,
    supportsPositionFundingAudit: true,
    supportsTradFiEquityPerp: false,
    supportsUsdtPrincipalRiskLedger: false,
    maxClientOrderIdLength: 26,
    clientOrderIdAllowsUnderscore: true,
    supportsBulkFundingRate: true,
    supportsBulkOpenInterest: true,
    usesPublicWeightBudget: false,
    supportsListingTimestamp: true,
  }),
};

export function getAllExchangeCapabilities(): Record<SupportedExchange, ExchangeCapabilities> {
  return { ...CAPABILITIES_BY_EXCHANGE };
}

export function resolveSupportedExchange(exchange?: string | null): SupportedExchange {
  const raw = String(exchange || process.env.EXCHANGE || "gate").trim().toLowerCase();
  if (raw === "binance") return "binance";
  if (raw === "okx") return "okx";
  return "gate";
}

export function getExchangeCapabilities(exchange?: string | null): ExchangeCapabilities {
  return CAPABILITIES_BY_EXCHANGE[resolveSupportedExchange(exchange)];
}

/**
 * Generate a cross-exchange safe clientOrderId: alphanumeric only, <= 20 chars.
 * Satisfies Binance (<=36), OKX (<=32, [a-zA-Z0-9]), and Gate ('t-' + <=26 = <=28 bytes).
 */
export function buildCrossExchangeClientOrderId(prefix: string, contract?: string, randomHexBytes = 5): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9]/g, "").slice(0, 4) || "id";
  const cleanSym = contract ? contract.replace(/_USDT$/i, "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) : "";
  const suffix = randomBytes(randomHexBytes).toString("hex");
  return `${cleanPrefix}${cleanSym}${suffix}`.slice(0, 26);
}

export interface ExchangeUserDataStreamStatus {
  exchange: SupportedExchange;
  enabled: boolean;
  running: boolean;
  connected: boolean;
  testnet: boolean;
  reconnectAttempts: number;
  lastEventAt: number | null;
  lastEventType: string | null;
  lastSyncAt: number | null;
  lastError: string | null;
  connectedSince: number | null;
  eventsReceived: number;
  syncsTriggered: number;
}

export interface ExchangeUserDataStreamCallbacks {
  onPositionsRefreshed?: (positions: any[]) => void;
}
