import type { Client } from "@libsql/client";
import { buildHoldingDiagnostics, type HoldingEvidence, type EvidenceRow, type HoldingWindow } from "./holdingDiagnostics";
import { holdingJsonSql, holdingQueryScope, holdingReadLimitMessage, holdingTimeSql, type HoldingPredicate } from "./holdingQueryScope";

/** Consistent online read transaction. Never initializes storage, migrates, or reads configuration secrets. */
export async function readHoldingQuery(db: Client, maxRows = 20000, window?: HoldingWindow): Promise<HoldingEvidence> {
  const tx = await db.transaction("read");
  try { return await readHoldingEvidence(tx, maxRows, false, window); }
  finally { await tx.rollback(); tx.close(); }
}

/** Allows a caller's larger report to share the exact same read snapshot. */
export async function readHoldingEvidence(tx: Pick<Client, 'execute'>, maxRows = 20000, entrySummaryOnly = false, window?: HoldingWindow): Promise<HoldingEvidence> {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 100000) throw new Error("诊断读取上限无效");
  const missingTables: string[] = [];
    const tables = new Set((await tx.execute("SELECT name FROM sqlite_master WHERE type IN ('table','view')")).rows.map(r => String(r.name)));
    const schemas = new Map<string, Set<string>>();
    for (const table of ["quant_owned_fills", "quant_exchange_fills", "trades", "quant_events", "quant_order_intents", "positions", "quant_exit_requests", "quant_protection_observations", "trade_action_arbitrations"]) {
      if (tables.has(table)) schemas.set(table, new Set((await tx.execute(`PRAGMA table_info("${table}")`)).rows.map(r => String(r.name))));
    }
    const read = async (table: string, columns: string[], order: string[], predicate?: HoldingPredicate): Promise<EvidenceRow[]> => {
      if (!tables.has(table)) { missingTables.push(table); return []; }
      const available = schemas.get(table)!;
      const absent = columns.filter(c => !available.has(c));
      if (absent.length) missingTables.push(`${table}:missing_columns:${absent.join(",")}`);
      const rows = (await tx.execute({ sql: `SELECT ${columns.map(c => available.has(c) ? `"${c}"` : `NULL AS "${c}"`).join(",")} FROM "${table}" ${predicate ? `WHERE ${predicate.sql}` : ''} ORDER BY ${order.filter(c => available.has(c)).map(c => `"${c}"`).join(",") || "1"} LIMIT ?`, args: [...(predicate?.args ?? []), maxRows + 1] })).rows;
      if (rows.length > maxRows) throw new Error(window ? holdingReadLimitMessage : "账本超过在线诊断读取上限，请使用离线完整导出；未生成截断统计");
      return rows as EvidenceRow[];
    };
    if (!tables.has("quant_owned_fills") && tables.has("quant_pool_fill_allocations") &&
        (await tx.execute("SELECT 1 FROM quant_pool_fill_allocations LIMIT 1")).rows.length)
      throw new Error("共享成交缺少归属视图，无法安全统计");
    const fillTable = tables.has("quant_owned_fills") ? "quant_owned_fills" : "quant_exchange_fills";
    const selected = window ? await holdingQueryScope(tx, schemas, fillTable, window, maxRows) : undefined;
    const coreScope = (table: string, timeColumn: string): HoldingPredicate | undefined => {
      if (!selected || !schemas.get(table)?.has("position_uid")) return undefined;
      // Unattributed rows cannot be joined to a lifecycle; retain window-local gaps.
      const time = schemas.get(table)?.has(timeColumn) ? holdingTimeSql(timeColumn) : "NULL";
      return { sql: `position_uid IN (SELECT value FROM json_each(?)) OR (position_uid IS NULL AND (${time} >= ? AND ${time} < ? OR ${time} IS NULL))`,
        args: [JSON.stringify([...selected]), window!.from, window!.to] };
    };
    const data: HoldingEvidence = {
      fills: await read(fillTable, ["environment", "contract", "fill_id", "position_uid", "order_id", "payload", "timestamp", "type", "pnl"], ["environment", "contract", "timestamp", "fill_id", "position_uid"], coreScope(fillTable, "timestamp")),
      trades: await read("trades", ["id", "order_id", "symbol", "position_uid", "side", "type", "price", "quantity", "leverage", "pnl", "fee", "timestamp", "status"], ["timestamp", "id"], coreScope("trades", "timestamp")),
      positions: await read("positions", ["position_uid", "symbol", "quantity", "opened_at", "intent_note", "opened_strategy"], ["position_uid"], coreScope("positions", "opened_at")),
      events: [], orders: [], exitRequests: [], protections: [], actions: [],
      missingTables,
    };
    // The SQL cohort is deliberately conservative. Replay core evidence to discard old
    // closed peers before reading high-volume monitoring events. Do not apply strategy
    // or environment filters until attribution evidence has been loaded.
    const uids = window ? buildHoldingDiagnostics(data, { from: window.from, to: window.to }).lifecycles.map(p => p.positionUid) : [];
    const linked = (table: string, timeColumn: string, fields: string[]): HoldingPredicate | undefined => {
      if (!window) return undefined;
      const available = schemas.get(table);
      if (!available) return undefined;
      const expressions = fields.filter(f => available.has(f.split(":")[0])).map(f => {
        const [column, path] = f.split(":");
        return path ? holdingJsonSql(column, path) : column;
      });
      const sql = expressions.length ? `(${expressions.map(f => `${f} IN (SELECT value FROM json_each(?))`).join(" OR ")})` : "1";
      const args: (string | number)[] = expressions.map(() => JSON.stringify(uids));
      if (available.has(timeColumn)) { args.push(window.to); return { sql: `${sql} AND ${holdingTimeSql(timeColumn)} < ?`, args }; }
      return { sql, args };
    };
    let orderScope = linked("quant_order_intents", "created_at", ["context_json:$.position.position_uid"]);
    // Include every environment for an order ID, including journals without a position UID.
    if (window && schemas.get("quant_order_intents")?.has("order_id")) {
      const ids = [...new Set([...data.fills, ...data.trades].map(f => f.order_id).filter(id => typeof id === "string"))];
      orderScope = { sql: `(${orderScope?.sql ?? "0"}) OR order_id IN (SELECT value FROM json_each(?))`,
        args: [...(orderScope?.args ?? []), JSON.stringify(ids)] };
      if (schemas.get("quant_order_intents")?.has("created_at")) {
        orderScope.sql = `(${orderScope.sql}) AND ${holdingTimeSql("created_at")} < ?`;
        orderScope.args.push(window.to);
      }
    }
    data.orders = await read("quant_order_intents", ["client_order_id", "environment", "execution", "symbol", "action", "order_id", "status", "context_json", "created_at", "updated_at"], ["environment", "created_at", "client_order_id"], orderScope);
    data.events = await read("quant_events", ["id", "symbol", "strategy", "execution", "status", "reason", "payload", "created_at"], ["created_at", "id"],
      linked("quant_events", "created_at", ["payload:$.positionUid", "payload:$.result.positionUid"]) ?? (entrySummaryOnly ? { sql: "status IN ('opened','closed')", args: [] } : undefined));
    if (!entrySummaryOnly) {
      data.exitRequests = await read("quant_exit_requests", ["position_uid", "environment", "context_json", "created_at"], ["environment", "position_uid"], linked("quant_exit_requests", "created_at", ["position_uid"]));
      data.protections = await read("quant_protection_observations", ["id", "environment", "position_uid", "observed_at"], ["environment", "position_uid", "observed_at", "id"], linked("quant_protection_observations", "observed_at", ["position_uid"]));
      data.actions = await read("trade_action_arbitrations", ["id", "position_uid", "source", "reason_code", "decision", "created_at"], ["created_at", "id"], linked("trade_action_arbitrations", "created_at", ["position_uid"]));
    }
    return data;
}
