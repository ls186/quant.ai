import type { Client } from "@libsql/client";
import type { ExecutionFill } from "../services/executionFills";

/** Call only inside the transaction writing the corresponding trades and position. */
export async function recordOwnedExecution(
  tx: Pick<Client, "execute">,
  environment: string,
  uid: string,
  riskProfile: string,
  fill: ExecutionFill,
  type: "open" | "close",
  pnl: number | null,
) {
  if (!uid || !environment || !fill.id || !fill.orderId || !Number.isSafeInteger(fill.timestamp) ||
      fill.timestamp <= 0 || (type === "close" ? !Number.isFinite(pnl) : pnl !== null))
    throw Error("成交归属或损益不完整");
  const key = [environment, fill.contract, fill.id];
  const prior = (await tx.execute({
    sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND contract=? AND fill_id=?",
    args: key,
  })).rows[0];
  const payload = JSON.stringify(fill);
  if (prior) {
    if (prior.position_uid !== uid || prior.order_id !== fill.orderId || prior.type !== type ||
        prior.timestamp !== fill.timestamp || prior.payload !== payload || prior.risk_profile !== riskProfile ||
        (pnl === null ? prior.pnl !== null : prior.pnl === null || Math.abs(Number(prior.pnl)-pnl)>1e-9))
      throw Error("已记账成交与当前归属或费用冲突");
    return;
  }
  await tx.execute({
    sql: `INSERT INTO quant_exchange_fills(environment,contract,fill_id,position_uid,order_id,payload,timestamp,risk_profile,type,pnl)
          VALUES(?,?,?,?,?,?,?,?,?,?)`,
    args: [...key, uid, fill.orderId, payload, fill.timestamp, riskProfile, type, pnl],
  });
}
