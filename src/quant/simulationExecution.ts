import { assertOrderQuantity, contractNumber, floorContractsForMargin, floorOrderQuantity, meetsMinimumNotional, readContractQuantityRules } from "../utils/orderUtils";
import { scannerUsesMainnet } from "../services/scannerMarketSource";
import { quantEnvironment } from "./environment";

export function quantSimulationSource() {
  const environment = quantEnvironment();
  return `${environment.exchange}:${scannerUsesMainnet() ? "live" : environment.network}`;
}

/** Freeze only public constraints; account credentials/settings are not replay inputs. */
export function freezeSimulationInstrument(info: any, contract: string, source: string, observedAt: number) {
  const rules = readContractQuantityRules(info, "market");
  const minNotional = info.minNotional === undefined ? 0 : contractNumber(info.minNotional);
  const rawMaximum = info.maxLeverage ?? info.leverageMax ?? info.leverage_max;
  const maxLeverage = rawMaximum === undefined ? null : contractNumber(rawMaximum);
  if (!/^[A-Z0-9]+_USDT$/.test(contract) || !/^(binance|gate|okx):(live|testnet)$/.test(source) ||
      !Number.isSafeInteger(observedAt) || observedAt <= 0 || !Number.isFinite(minNotional) || minNotional < 0 ||
      (maxLeverage !== null && (!Number.isFinite(maxLeverage) || maxLeverage < 1))) throw new Error("影子合约元数据快照无效");
  return { protocol: 1 as const, contract, source, observedAt,
    info: { marketOrderSizeMin: rules.min, marketOrderSizeMax: rules.max, marketLotSize: rules.step, quantoMultiplier: rules.multiplier, minNotional, maxLeverage } };
}
export type SimulationInstrument = ReturnType<typeof freezeSimulationInstrument>;
export function validateSimulationInstrument(value: SimulationInstrument | null | undefined, contract: string, source: string, now: number) {
  if (!value || value.protocol !== 1 || value.contract !== contract || value.source !== source ||
      !Number.isSafeInteger(value.observedAt) || value.observedAt > now || now - value.observedAt > 15000)
    throw new Error("影子合约元数据缺失、过期或来源不一致");
  // Normalize again to reject missing/invalid constraints on replay, not just at capture time.
  const normalized = freezeSimulationInstrument(value.info, contract, source, value.observedAt);
  if (JSON.stringify(normalized) !== JSON.stringify(value)) throw new Error("影子合约元数据格式不一致");
  return value.info;
}

/** Simulated market quantity follows the same published grid, without increasing the budget. */
export function sizeQuantSimulation(info: any, entry: number, marginBudget: number, leverage: number, primaryMarginCap?: number) {
  if (primaryMarginCap !== undefined) marginBudget = Math.min(marginBudget, primaryMarginCap);
  if (![entry, marginBudget, leverage].every(n => Number.isFinite(n) && n > 0) || !Number.isInteger(leverage) || leverage > 125)
    throw new Error("影子成交价格、保证金或杠杆无效");
  const rules = readContractQuantityRules(info, "market");
  const minNotional = info.minNotional === undefined ? 0 : contractNumber(info.minNotional);
  if (!Number.isFinite(minNotional) || minNotional < 0) throw new Error("影子最低名义金额约束无效");
  // Only a matched shadow reapplies an actual fill. Preserve the exchange preflight estimate.
  const contracts = primaryMarginCap === undefined
    ? floorOrderQuantity(marginBudget * leverage / (entry * rules.multiplier), rules.step, rules.max)
    : floorContractsForMargin(marginBudget, leverage, entry, rules);
  assertOrderQuantity(contracts, rules);
  const quantity = contracts * rules.multiplier, notional = quantity * entry, margin = notional / leverage;
  if (![quantity, notional, margin].every(n => Number.isFinite(n) && n > 0) || margin > marginBudget + Number.EPSILON * marginBudget * 4)
    throw new Error("影子合约数量超出批准保证金");
  if (!meetsMinimumNotional(quantity, entry, minNotional)) throw new Error("影子名义金额低于合约最小值；禁止增量凑单");
  return { protocol: 1, orderType: "market" as const, rules: { ...rules, minNotional }, contracts, quantity, notional, margin };
}
