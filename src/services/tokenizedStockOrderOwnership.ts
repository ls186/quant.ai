import type { Client } from "@libsql/client";
import { isExternalObserveOnlyPosition, isUsEquityExchangeSymbol } from "./externalPositionPolicy";

export const TOKENIZED_ORDER_PENDING = "('prepared','submitted','uncertain')";

export const TOKENIZED_ORDER_SCHEMA = `
CREATE TABLE IF NOT EXISTS tokenized_stock_contract_orders (
  client_order_id TEXT PRIMARY KEY,
  idempotency_key TEXT UNIQUE,
  environment TEXT NOT NULL,
  contract TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('open','close')),
  status TEXT NOT NULL CHECK(status IN ('prepared','submitted','uncertain','completed','unfilled','aborted')),
  request_json TEXT NOT NULL,
  context_json TEXT NOT NULL,
  order_id TEXT,
  observed_quantity REAL NOT NULL DEFAULT 0,
  observed_terminal INTEGER NOT NULL DEFAULT 0,
  fill_evidence_json TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tokenized_contract_active_order
  ON tokenized_stock_contract_orders(environment, contract) WHERE status IN ${TOKENIZED_ORDER_PENDING};
`;

export async function readTokenizedStockExecutionOwnership(db: Pick<Client, "execute">, environmentId: string) {
  const tables = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('tokenized_stock_contract_orders','tokenized_stock_contract_positions')");
  const names = new Set(tables.rows.map(row => row.name));
  const [orders, positions] = await Promise.all([
    names.has("tokenized_stock_contract_orders") ? db.execute({
      sql: `SELECT client_order_id,contract,action FROM tokenized_stock_contract_orders WHERE environment=? AND status IN ${TOKENIZED_ORDER_PENDING}`,
      args: [environmentId],
    }) : { rows: [] },
    names.has("tokenized_stock_contract_positions") ? db.execute(
      "SELECT * FROM tokenized_stock_contract_positions WHERE status='OPEN' AND quantity>0",
    ) : { rows: [] },
  ]);
  let legacyUnattributed = false;
  const legacySymbols = new Set<string>();
  const owned = positions.rows.flatMap(row => {
    const contract = String(row.contract), symbol = contract.replace(/_USDT$/, "");
    const metadata = JSON.parse(String(row.metadata_json ?? "{}")) || {};
    if (metadata.executionMode === "dry_run") return [];
    if (!metadata.executionEnvironment) {
      legacyUnattributed = true;
      legacySymbols.add(symbol);
      return [];
    }
    if (metadata.executionEnvironment !== environmentId) return [];
    if (row.side !== "long" && row.side !== "short") throw new Error("美股代币合约持仓方向无效");
    const quantity = Number(row.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) throw new Error("美股代币合约持仓数量无效");
    const stopLossNum = Number(row.stop_loss ?? metadata.stopLoss);
    const takeProfitNum = Number(row.take_profit ?? metadata.takeProfit);
    const entryPriceNum = Number(row.entry_price);
    const leverageNum = Number(row.leverage);
    const nativeStopOrderId = String(row.native_stop_order_id ?? metadata.nativeStopOrderId ?? "").trim() || undefined;
    const nativeTpOrderId = String(metadata.nativeTpOrderId ?? "").trim() || undefined;
    return [{
      positionId: String(row.position_id),
      contract,
      symbol,
      side: row.side as "long" | "short",
      quantity,
      entryPrice: Number.isFinite(entryPriceNum) && entryPriceNum > 0 ? entryPriceNum : undefined,
      leverage: Number.isFinite(leverageNum) && leverageNum > 0 ? leverageNum : undefined,
      stopLoss: Number.isFinite(stopLossNum) && stopLossNum > 0 ? stopLossNum : null,
      takeProfit: Number.isFinite(takeProfitNum) && takeProfitNum > 0 ? takeProfitNum : null,
      nativeStopOrderId,
      nativeTpOrderId,
      source: String(row.source || ""),
      externalObserveOnly: isExternalObserveOnlyPosition({ source: row.source, metadata }),
    }];
  });
  return {
    pending: orders.rows.map(row => ({
      clientOrderId: String(row.client_order_id), contract: String(row.contract), symbol: String(row.contract).replace(/_USDT$/, ""),
      action: row.action as "open" | "close",
    })),
    positions: owned,
    legacyUnattributed,
    legacySymbols: [...legacySymbols],
  };
}

export async function filterOutTokenizedStockExchangePositions<
  T extends { contract?: string | null; size?: string | number | null; positionSide?: string | null; posSide?: string | null },
>(db: Pick<Client, "execute">, environmentId: string, exchangePositions: T[]): Promise<T[]> {
  if (!exchangePositions.length) return exchangePositions;
  const ownership = await readTokenizedStockExecutionOwnership(db, environmentId).catch(() => null);
  const ownedKeys = new Set(
    (ownership?.positions ?? []).map((pos) => `${pos.contract.toUpperCase()}:${pos.side}`),
  );
  const result: T[] = [];
  for (const pos of exchangePositions) {
    const contract = String(pos.contract || "").trim().toUpperCase();
    const rawSide = String(pos.positionSide || pos.posSide || "").toLowerCase();
    const side = rawSide === "short" ? "short" : rawSide === "long" ? "long" : Number(pos.size || 0) < 0 ? "short" : "long";
    if (ownedKeys.has(`${contract}:${side}`)) continue;
    // Defensive guard: also exclude unregistered newly-opened US equity perp contracts
    // before the 30s tokenized-stock sync loop persists them locally.
    const baseSymbol = contract.replace(/_USDT$/i, "").replace(/USDT$/i, "");
    if (baseSymbol && (await isUsEquityExchangeSymbol(baseSymbol).catch(() => false))) {
      continue;
    }
    result.push(pos);
  }
  return result;
}
