import type { Client } from "@libsql/client";
import { exchangeDecimal } from "../utils/exchangeDecimal";

export const ACCOUNT_SEED_KEY = "account_history:configured_seed";

export function configuredInitialBalance(value: unknown = process.env.INITIAL_BALANCE): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "string" && !value.trim()) return null;
  try {
    const balance = exchangeDecimal(value, "INITIAL_BALANCE");
    return Number.isFinite(balance) && balance > 0 ? balance : null;
  } catch {
    return null;
  }
}

/** Insert only into an empty ledger. Persist provenance atomically, never infer it from amounts. */
export async function seedConfiguredAccountHistory(db: Pick<Client, "transaction">, balance: number | null) {
  if (balance === null || !Number.isFinite(balance) || balance <= 0) return;
  const tx = await db.transaction("write");
  try {
    const timestamp = new Date().toISOString();
    const inserted = await tx.execute({
      sql: `INSERT INTO account_history(timestamp,total_value,available_cash,unrealized_pnl,realized_pnl,return_percent)
            SELECT ?,?,?,0,0,0 WHERE NOT EXISTS (SELECT 1 FROM account_history)`,
      args: [timestamp, balance, balance],
    });
    if (inserted.rowsAffected) {
      await tx.execute({
        sql: `INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`,
        args: [ACCOUNT_SEED_KEY, String(inserted.lastInsertRowid), timestamp],
      });
    }
    await tx.commit();
  } catch (error) {
    if (!tx.closed) await tx.rollback();
    throw error;
  } finally { tx.close(); }
}
