import type { MigrationDefinition } from "./migrations";

/** runMigration owns the write transaction, including index restoration and the migration marker. */
export const nullableAccountUplMigration: MigrationDefinition = {
  id: "20261224_account_history_nullable_upl",
  description: "账户历史以 NULL 区分缺失的未实现盈亏和显式零值",
  checksum: "account-history-nullable-upl:v1",
  async up(db) {
    const columns = await db.execute("PRAGMA table_info(account_history)");
    const upl = columns.rows.find(row => row.name === "unrealized_pnl");
    if (!upl) throw new Error("account_history.unrealized_pnl missing");
    if (!Number(upl.notnull)) return;

    // Older installations appended wallet_balance_usdt. Retain their exact column order and constraints.
    const schema = await db.execute(`SELECT type, sql FROM sqlite_master
      WHERE tbl_name='account_history' AND sql IS NOT NULL AND type IN ('table','index','trigger')`);
    const ddl = String(schema.rows.find(row => row.type === "table")?.sql);
    const body = ddl.slice(ddl.indexOf("("));
    const nullable = body.replace(/([,(]\s*"?unrealized_pnl"?\s+REAL)\s+NOT\s+NULL\b/i, "$1");
    if (nullable === body) throw new Error("Unsupported account_history.unrealized_pnl definition");
    await db.execute("CREATE TABLE account_history_nullable " + nullable);
    await db.execute("INSERT INTO account_history_nullable SELECT * FROM account_history");
    // Retention may have removed the highest id, even when no rows remain.
    await db.execute(`UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE(
      (SELECT seq FROM sqlite_sequence WHERE name='account_history'), 0))
      WHERE name='account_history_nullable'`);
    await db.execute("DROP TABLE account_history");
    await db.execute("ALTER TABLE account_history_nullable RENAME TO account_history");
    for (const row of schema.rows) {
      if (row.type !== "table") await db.execute(String(row.sql));
    }
  },
};
