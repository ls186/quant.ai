import type { Client } from "@libsql/client";
import { OrderNotSubmittedError } from "./orderSubmissionError";

/** Re-read policy at dispatch, even for a previously approved decision or retry. */
export async function entryRestriction(symbol: string, stockMode?: string) {
  const { entryBlock } = await import("../system/instrumentPolicy");
  return stockMode === undefined
    ? entryBlock(symbol)
    : entryBlock(symbol, "tokenized_equity_derivative", stockMode);
}

export async function assertEntryAuthorized(symbol: string, stockMode?: string, db?: Client) {
  const reason = await entryRestriction(symbol, stockMode);
  if (reason) throw new OrderNotSubmittedError(`${symbol} 禁止新增风险 (${reason})`);
  if (db) await assertLocalEntryPolicy(db, symbol, stockMode);
}

export async function assertLocalEntryPolicy(db: Pick<Client, "execute">, symbol: string, stockMode?: string) {
  let reason;
  // Also honor the execution DB when the catalog uses a separate reader.
  const { loadPolicy, policyBlock, policySymbol } = await import("../system/instrumentPolicy");
  try {
    reason = policyBlock(await loadPolicy(db, stockMode ? "tokenized_equity_derivative" : "crypto_perp", stockMode), policySymbol(symbol));
  } catch { reason = "policy_unavailable"; }
  if (reason) throw new OrderNotSubmittedError(`${symbol} 禁止新增风险 (${reason})`);
}

/** Catalog outages and ranking changes do not revoke already working orders. */
export function revocationReason(reason: string | null) {
  return reason === "explicit_deny" || reason === "manage_only" || reason === "outside_allowlist"
    ? reason : null;
}

export function verifyEntryReceipt(raw: unknown, orderId: string | null, clientId: string, contract: string) {
  const receipt = raw as Record<string, unknown> | null;
  if (!orderId || String(receipt?.id ?? receipt?.orderId) !== orderId ||
      receipt?.contract !== contract || receipt.clientOrderId !== clientId ||
      receipt.reduceOnly || receipt.reduce_only)
    throw new Error("resting_entry_receipt_mismatch");
}
