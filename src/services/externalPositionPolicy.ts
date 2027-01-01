import { US_EQUITY_SECTOR_MAP, getTokenizedStockContractSettings, normalizeTokenizedStockContract } from "./tokenizedStockContractConfig";
import { BINANCE_US_EQUITY_PRESETS } from "./tokenizedStockContractUniverse";
import type { NormalizedOpenOrder } from "../utils/openOrdersFormat";

const STATIC_US_EQUITY_BASE_SYMBOLS: Set<string> = (() => {
  const set = new Set<string>(Object.keys(US_EQUITY_SECTOR_MAP).map((s) => s.toUpperCase()));
  for (const group of BINANCE_US_EQUITY_PRESETS) {
    for (const sym of group.symbols) {
      const base = normalizeTokenizedStockContract(sym).baseSymbol;
      if (base) set.add(base.toUpperCase());
    }
  }
  return set;
})();

function parseJsonObject(raw: unknown): Record<string, any> | null {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

/**
 * 判断一条持仓记录（加密 positions 行或美股 tokenized_stock_contract_positions 对象）
 * 是否属于「交易所外部手动开仓 · 仅观测不干预」状态。
 *
 * 规则：
 * - 若由交易所对账识别的外部手动仓（source/opened_strategy === 'exchange_manual'），默认 observeOnly = true；
 * - 若用户在仪表盘抽屉中明确取消勾选「暂停后台自动管理」(pauseAutoManage === false)，则视为用户已主动交由系统托管。
 */
export function isExternalObserveOnlyPosition(row: {
  source?: unknown;
  opened_strategy?: unknown;
  openedStrategy?: unknown;
  intent_note?: unknown;
  intentNote?: unknown;
  metadata?: unknown;
  metadata_json?: unknown;
} | null | undefined): boolean {
  if (!row) return false;
  const note = parseJsonObject(row.intent_note ?? row.intentNote ?? row.metadata ?? row.metadata_json);
  const mp = note?.manualProtection && typeof note.manualProtection === "object" ? note.manualProtection : null;
  const to = note?.manualTimeoutOverride && typeof note.manualTimeoutOverride === "object" ? note.manualTimeoutOverride : null;
  const ext = note?.externalManual && typeof note.externalManual === "object" ? note.externalManual : null;

  // 若用户在前端明确保存了 pauseAutoManage = false（主动托管），则解除仅观测隔离
  if (mp && mp.pauseAutoManage === false) return false;
  if (to && to.pauseAutoManage === false) return false;
  if (ext && ext.observeOnly === false) return false;

  if (ext && ext.observeOnly === true) return true;

  const src = String(row.source || "").trim().toLowerCase();
  const strat = String(row.opened_strategy ?? row.openedStrategy ?? "").trim().toLowerCase();
  if (src === "exchange_manual" || strat === "exchange_manual") {
    return true;
  }
  return false;
}

export function buildExternalManualIntentNote(existing?: unknown, extra?: Record<string, unknown>): string {
  const prev = parseJsonObject(existing) || {};
  const now = new Date().toISOString();
  const next = {
    ...prev,
    externalManual: {
      ...(prev.externalManual && typeof prev.externalManual === "object" ? prev.externalManual : {}),
      observeOnly: true,
      discoveredAt: prev.externalManual?.discoveredAt || now,
      updatedAt: now,
    },
    manualProtection: {
      ...(prev.manualProtection && typeof prev.manualProtection === "object" ? prev.manualProtection : {}),
      pauseAutoManage: true,
      source: "exchange_manual",
      updatedAt: now,
    },
    ...(extra || {}),
  };
  return JSON.stringify(next);
}

/**
 * 判断交易所合约/标的是否属于币安美股永续宇宙，用于外部仓位与私有 WebSocket 事件精准分流，杜绝加密/美股串表。
 */
export async function isUsEquityExchangeSymbol(
  symbolOrContract: string,
  extraKnownSymbols?: Iterable<string>,
): Promise<boolean> {
  const norm = normalizeTokenizedStockContract(symbolOrContract);
  const base = norm.baseSymbol.toUpperCase();
  if (!base) return false;
  if (STATIC_US_EQUITY_BASE_SYMBOLS.has(base)) return true;
  if (extraKnownSymbols) {
    for (const s of extraKnownSymbols) {
      if (normalizeTokenizedStockContract(s).baseSymbol.toUpperCase() === base) return true;
    }
  }
  try {
    const settings = await getTokenizedStockContractSettings();
    for (const item of settings.watchlist || []) {
      if (normalizeTokenizedStockContract(item.symbol || item.contract).baseSymbol.toUpperCase() === base) {
        return true;
      }
    }
  } catch {}
  return false;
}

/** Display-only. An untracked entry is never an authorization to trade or cancel. */
export async function externalEquityEntries(
  orders: NormalizedOpenOrder[],
  tracked: ReadonlyArray<{ contract: string; id: string; orderId: string | null }>,
) {
  const keys = new Set<string>();
  for (const row of tracked) {
    const contract = normalizeTokenizedStockContract(row.contract).contract;
    if (row.orderId) keys.add(`${contract}:order:${row.orderId}`);
    keys.add(`${contract}:client:${row.id}`);
  }
  const entries: NormalizedOpenOrder[] = [];
  for (const order of orders) {
    if (order.reduceOnly || order.orderType !== "limit" || order.stopPrice > 0 ||
        order.price <= 0 || order.remainingQuantity <= 0 ||
        (order.side === "long" ? order.orderSide !== "buy" : order.orderSide !== "sell")) continue;
    const contract = normalizeTokenizedStockContract(order.contract).contract;
    const key = `${contract}:order:${order.id}`;
    if (keys.has(key) || keys.has(`${contract}:client:${order.clientOrderId}`) ||
        !await isUsEquityExchangeSymbol(contract)) continue;
    keys.add(key);
    entries.push(order);
  }
  return entries;
}

export function isStaticUsEquitySymbol(symbolOrContract: string): boolean {
  const base = normalizeTokenizedStockContract(symbolOrContract).baseSymbol.toUpperCase();
  return Boolean(base && STATIC_US_EQUITY_BASE_SYMBOLS.has(base));
}
