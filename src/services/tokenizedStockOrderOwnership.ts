import type { Client } from "@libsql/client";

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
      "SELECT position_id,contract,side,quantity,metadata_json FROM tokenized_stock_contract_positions WHERE status='OPEN' AND quantity>0",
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
    return [{ positionId: String(row.position_id), contract, symbol, side: row.side as "long" | "short", quantity }];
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
