import type { Client } from "@libsql/client";
import type { HoldingWindow } from "./holdingDiagnostics";

type Reader = Pick<Client, "execute">;
export type HoldingPredicate = { sql: string; args: (string | number)[] };
export const holdingReadLimitMessage = "所选范围关联的持仓证据超过在线诊断读取上限，请缩小时间范围或使用离线完整导出；未生成截断统计";

// Normalize the ledger's integer milliseconds and ISO/SQLite UTC text alike.
export const holdingTimeSql = (column: string) =>
  `CASE WHEN typeof(${column}) IN ('integer','real') THEN
    CASE WHEN ${column} > 0 AND ${column} <= 9007199254740991 AND CAST(${column} AS INTEGER) = ${column} THEN ${column} END
    WHEN ${column} GLOB '????-??-?? ??:??:??' OR ${column} GLOB '????-??-??T*Z'
      OR ${column} GLOB '????-??-??T*[+-]??:??'
    THEN ROUND((julianday(${column}) - 2440587.5) * 86400000) END`;
export const holdingJsonSql = (column: string, path: string) =>
  `json_extract(CASE WHEN json_valid(${column}) THEN ${column} ELSE '{}' END, '${path}')`;

/** Only discard demonstrably flat, old lifecycles. Unknown or conflicting evidence stays eligible.
 * Selection uses all environments: shared fills and ambiguous order ownership must survive filtering.
 */
export async function holdingQueryScope(
  tx: Reader, schemas: Map<string, Set<string>>, fillTable: string, window: HoldingWindow, maxRows: number,
): Promise<Set<string>> {
  const selected = new Set<string>();
  const add = (rows: Array<Record<string, unknown>>) => {
    if (rows.length > maxRows) throw new Error(holdingReadLimitMessage);
    for (const row of rows) if (typeof row.position_uid === "string") selected.add(row.position_uid);
    if (selected.size > maxRows) throw new Error(holdingReadLimitMessage);
  };
  for (const table of [fillTable, "trades", "positions"]) {
    const columns = schemas.get(table);
    if (!columns?.has("position_uid")) continue;
    const has = (...names: string[]) => names.every(name => columns.has(name));
    let sql = `SELECT DISTINCT position_uid FROM "${table}"`;
    let args: (string | number)[] = [];
    if (table === "positions" && has("opened_at")) {
      const at = holdingTimeSql("opened_at");
      // Current metadata can expose a different/unknown environment for a reused UID.
      // Keep it even when another environment's ledger is already flat.
      sql += ` WHERE (${at} < ? OR ${at} IS NULL)`;
      args = [window.to];
    } else if (table !== "positions" && has("timestamp", "type", "order_id", ...(table === fillTable ? ["environment", "contract", "fill_id", "payload"] : ["quantity", "status"]))) {
      const at = holdingTimeSql("timestamp");
      const quantity = table === fillTable ? holdingJsonSql("payload", "$.quantity") : "quantity";
      const invalid = table === fillTable ? [
        `json_type(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.quantity') NOT IN ('integer','real')`,
        `json_type(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.price') NOT IN ('integer','real')`,
        ...["fill_id", "order_id"].map(column => `typeof(${column}) <> 'text' OR length(${column}) NOT BETWEEN 1 AND 200 OR ${column} GLOB '*[^a-zA-Z0-9_:./-]*'`),
        ...["id", "orderId", "contract", "timestamp"].flatMap((key, i) => {
          const value = holdingJsonSql("payload", `$.${key}`), column = ["fill_id", "order_id", "contract", "timestamp"][i];
          return [`${value} IS NOT ${column}`, `(typeof(${value}) <> typeof(${column})
            AND NOT (typeof(${value}) IN ('integer','real') AND typeof(${column}) IN ('integer','real')))`];
        }),
        `${holdingJsonSql("payload", "$.price")} <= 0`,
        `${holdingJsonSql("payload", "$.price")} > 1e300`,
        `${holdingJsonSql("payload", "$.positionSide")} NOT IN ('long','short','net')`,
        `${holdingJsonSql("payload", "$.side")} NOT IN ('buy','sell')`,
      ].map(check => `COALESCE((${check}), 1)`).join(" OR ") :
        "typeof(quantity) NOT IN ('integer','real') OR typeof(order_id) <> 'text' OR length(order_id) NOT BETWEEN 1 AND 200 OR order_id GLOB '*[^a-zA-Z0-9_:./-]*'";
      const identity = table === fillTable ? "fill_id" : "order_id";
      sql = `SELECT position_uid FROM "${table}"
        WHERE (${at} < ? OR ${at} IS NULL) ${table === "trades" ? "AND status = 'filled'" : ""}
        GROUP BY ${table === fillTable ? "environment, contract," : ""} position_uid
        HAVING MAX(${at}) >= ? OR COUNT(${at}) <> COUNT(*)
          OR SUM(CASE WHEN type = 'open' THEN ${quantity} ELSE -${quantity} END) <> 0
          OR SUM(CASE WHEN type = 'open' THEN 1 ELSE 0 END) = 0
          OR SUM(CASE WHEN type = 'close' THEN 1 ELSE 0 END) = 0
          OR MAX(CASE WHEN type = 'open' THEN ${at} END) >= MAX(CASE WHEN type = 'close' THEN ${at} END)
          OR COUNT(DISTINCT ${identity}) <> COUNT(*)
          OR MAX(CASE WHEN type NOT IN ('open','close') OR type IS NULL OR ${quantity} IS NULL
            OR ${quantity} <= 0 OR ${quantity} > 1e300 OR ${invalid} THEN 1 ELSE 0 END) = 1`;
      args = [window.to, window.from];
    }
    add((await tx.execute({ sql: `${sql} LIMIT ?`, args: [...args, maxRows + 1] })).rows);
  }

  // Close over shared executions and colliding order IDs before reading payloads. A peer's
  // entire lifecycle is required, otherwise allocation proof or capital attribution changes.
  const columns = schemas.get(fillTable);
  if (["position_uid", "contract", "order_id", "environment", "fill_id"].every(c => columns?.has(c))) {
    let frontier = [...selected];
    while (frontier.length) {
      // Reject a genuinely oversized cohort before expanding its ownership joins.
      const count = await tx.execute({ sql: `SELECT COUNT(*) AS n FROM (
        SELECT 1 FROM "${fillTable}" WHERE position_uid IN (SELECT value FROM json_each(?)) LIMIT ?
      )`, args: [JSON.stringify([...selected]), maxRows + 1] });
      if (Number(count.rows[0].n) > maxRows) throw new Error(holdingReadLimitMessage);
      const rows = (await tx.execute({ sql: `WITH own AS (
          SELECT contract, order_id, environment, fill_id FROM "${fillTable}"
          WHERE position_uid IN (SELECT value FROM json_each(?))
        ) SELECT peer.position_uid FROM "${fillTable}" peer JOIN own
          ON peer.contract = own.contract AND peer.order_id = own.order_id
        UNION SELECT peer.position_uid FROM "${fillTable}" peer JOIN own
          ON peer.contract = own.contract AND peer.environment = own.environment AND peer.fill_id = own.fill_id
        LIMIT ?`, args: [JSON.stringify(frontier), maxRows + 1] })).rows;
      frontier = rows.map(r => r.position_uid).filter((uid): uid is string => typeof uid === "string" && !selected.has(uid));
      add(rows);
    }
  }
  return selected;
}
