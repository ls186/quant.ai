import { getExchangeCapabilities } from "./exchangeCapabilities";
import { getExchangeType } from "./exchangeClient";
import {getRuntimeNumber, getRuntimeString} from "../utils/runtimeConfig";
import {alignOrderPrice, protectedIocPrice} from "../utils/orderUtils";
import {quantExecutionContext} from "../quant/executionContext";
import {quantEntryPlan,quantSizingPrices,usesBinanceValidationIoc,validationIocPrice} from "../quant/entryPlan";
import {QuantEntryBlockedError} from "../quant/entryGuard";
import type {QuantConfig, QuantSignal} from "../quant/strategies";

export function passiveMakerPrice(
  referencePrice: number,
  signalEntry: number,
  offsetBps: number,
  priceTick: number,
  side: "long" | "short",
): number {
  if (!Number.isFinite(referencePrice) || referencePrice <= 0 || !Number.isFinite(signalEntry) || signalEntry <= 0)
    throw new Error("被动 Maker 基准价格无效");
  if (!Number.isFinite(offsetBps) || offsetBps < 1 || offsetBps > 50)
    throw new Error("被动 Maker 偏离基点无效");
  const anchor = side === "long" ? Math.min(referencePrice, signalEntry) : Math.max(referencePrice, signalEntry);
  const raw = side === "long" ? anchor * (1 - offsetBps / 10000) : anchor * (1 + offsetBps / 10000);
  const aligned = Number.isFinite(priceTick) && priceTick > 0
    ? alignOrderPrice(raw, priceTick, side === "long" ? "down" : "up")
    : raw;
  if (!Number.isFinite(aligned) || aligned <= 0) throw new Error("被动 Maker 对齐价格无效");
  return aligned;
}

function entryPriceAllowed(signal: QuantSignal, config: QuantConfig, price: number) {
  try {
    quantEntryPlan(signal, config, price);
    return true;
  } catch (error) {
    if (!(error instanceof QuantEntryBlockedError)) throw error;
    return false;
  }
}

export async function buildOpenOrderExecutionParams(params: {
  contractInfo: any;
  executionReferencePrice: number;
  side: "long" | "short";
  quantBook?: {signal: QuantSignal; config: QuantConfig};
  scannerEntryRecheck?: boolean;
}) {
  const exchangeType = getExchangeType();
  const caps = getExchangeCapabilities(exchangeType);
  const quant = quantExecutionContext.getStore();
  const candidate = params.quantBook ?? quant;
  const binanceValidation = usesBinanceValidationIoc(exchangeType, candidate?.signal, candidate?.config);
  if (binanceValidation && !params.quantBook)
    throw new QuantEntryBlockedError("quant_entry_quote_stale", "Binance 验证单缺少可核验的执行盘口", {});
  const binanceProtectionRequired = binanceValidation || quant?.signal.strategy === "minute_scalp" || params.scannerEntryRecheck;
  const { quantBook, executionReferencePrice } = params;
  // Opt-in Post-Only (GTX/post_only/poc) passive Maker entry for any exchange supporting Post-Only.
  if (caps.supportsPostOnly && !binanceProtectionRequired && quantBook &&
      quantBook.signal.strategy === "range_reversion" && quantBook.config.execution !== "paper") {
    const makerFlag = (await getRuntimeString("QUANT_RANGE_MAKER_ENTRY_ENABLED", process.env.QUANT_RANGE_MAKER_ENTRY_ENABLED || "false")).trim().toLowerCase();
    if (makerFlag === "true") {
      const rawOffset = await getRuntimeNumber("QUANT_RANGE_MAKER_OFFSET_BPS", Number(process.env.QUANT_RANGE_MAKER_OFFSET_BPS || 5));
      const offsetBps = Math.max(1, Math.min(20, Number.isFinite(rawOffset) ? rawOffset : 5));
      const rawTtl = await getRuntimeNumber("QUANT_RANGE_MAKER_TTL_SECONDS", Number(process.env.QUANT_RANGE_MAKER_TTL_SECONDS || 180));
      const ttlSeconds = Math.max(30, Math.min(300, Number.isFinite(rawTtl) ? rawTtl : 180));
      const priceTick = Number(params.contractInfo?.priceTick ?? params.contractInfo?.tickSize ?? params.contractInfo?.price_tick);
      if (Number.isFinite(priceTick) && priceTick > 0) {
        const price = passiveMakerPrice(executionReferencePrice, quantBook.signal.entry, offsetBps, priceTick, params.side);
        if (entryPriceAllowed(quantBook.signal, quantBook.config, price)) {
          return {
            price,
            tif: "gtx",
            executionType: "passive_maker" as const,
            protectionPercent: 0,
            makerOffsetBps: offsetBps,
            ttlMs: Math.round(ttlSeconds * 1000),
          };
        }
      }
    }
  }
  if (quantBook?.signal.entryCostMode === "maker") {
    throw new QuantEntryBlockedError(
      "quant_maker_entry_unavailable",
      "信号按被动 Maker(GTX) 成本准入，当前无法构造有效 GTX 限价单，禁止降级为市价吃单",
      {
        exchangeType,
        execution: quantBook.config.execution,
        strategy: quantBook.signal.strategy,
      },
    );
  }
  let budgetIoc = false;
  if (exchangeType === "binance" && !binanceProtectionRequired &&
      process.env.BINANCE_QUANT_BUDGET_IOC_ENABLED === "true" && quantBook &&
      quantBook.signal.strategy !== "minute_scalp" && quantBook.config.execution !== "paper") {
    const { signal, config } = quantBook;
    const { riskPrice } = quantSizingPrices(signal, config, executionReferencePrice);
    budgetIoc = entryPriceAllowed(signal, config, executionReferencePrice) &&
      !entryPriceAllowed(signal, config, riskPrice);
  }
  if (exchangeType === "binance" && (binanceProtectionRequired || budgetIoc)) {
    // A fixed 3 bps exchange-enforced bound, never expanded to make a cost gate pass.
    const protectionPercent = 0.03;
    const priceTick=Number(params.contractInfo?.priceTick ?? params.contractInfo?.tickSize ?? params.contractInfo?.price_tick);
    const protectedPrice = protectedIocPrice(params.executionReferencePrice,protectionPercent,priceTick,params.side,'inward');
    const price = binanceValidation && params.quantBook ? validationIocPrice(params.quantBook.signal, params.quantBook.config,
      params.executionReferencePrice, protectedPrice, priceTick) : protectedPrice;
    if (!budgetIoc || (quantBook && entryPriceAllowed(quantBook.signal, quantBook.config, price)))
      return {price,tif:"ioc",executionType:"protected_ioc" as const,
        protectionPercent:price === protectedPrice ? protectionPercent : 0};
  }
  if (exchangeType !== "okx" && exchangeType !== "gate") {
    return { price: 0, tif: undefined as string | undefined, executionType: "market" as const };
  }

  const envSpecificDefault = exchangeType === "okx"
    ? process.env.OKX_OPEN_IOC_PROTECTION_PERCENT
    : process.env.GATE_OPEN_IOC_PROTECTION_PERCENT;
  const defaultProtectionPercent = Number.parseFloat(envSpecificDefault || process.env.OPEN_IOC_PROTECTION_PERCENT || "0.1") || 0.1;
  const genericProtectionPercent = await getRuntimeNumber("OPEN_IOC_PROTECTION_PERCENT", defaultProtectionPercent);
  const specificKey = exchangeType === "okx" ? "OKX_OPEN_IOC_PROTECTION_PERCENT" : "GATE_OPEN_IOC_PROTECTION_PERCENT";
  const protectionPercent = await getRuntimeNumber(specificKey, genericProtectionPercent);
  const boundedProtectionPercent = Math.max(0.01, Math.min(2, Number.isFinite(protectionPercent) ? protectionPercent : defaultProtectionPercent));
  const referencePrice = Number(params.executionReferencePrice);
  const priceTick = Number(params.contractInfo?.priceTick ?? params.contractInfo?.tickSize ?? params.contractInfo?.price_tick);
  const protectedPrice = protectedIocPrice(referencePrice,boundedProtectionPercent,priceTick,params.side);
  const price = params.quantBook?.config.execution === "testnet" ? validationIocPrice(params.quantBook.signal, params.quantBook.config,
    referencePrice, protectedPrice, priceTick) : protectedPrice;

  return {
    price,
    tif: "ioc",
    executionType: "protected_ioc" as const,
    protectionPercent: price === protectedPrice ? boundedProtectionPercent : 0,
  };
}
