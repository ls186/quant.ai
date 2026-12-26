import { AsyncLocalStorage } from "node:async_hooks";
import type { Client } from "@libsql/client";

// system_config.id is AUTOINCREMENT: deleting and recreating identical JSON
// creates a different authority even within the same millisecond.
export type ReductionVersion = { id: string; key: string; value: string; updatedAt: string };
export const nativeReductionDispatch = new AsyncLocalStorage<{
  version: ReductionVersion;
  positionUid: string;
  entryId: string;
  quantity: number;
  side: "long" | "short";
  environment: string;
  clockRejections: number;
  verify: (ownId:string) => Promise<void>;
}>();

// Issued only from the response to the signed market reduction POST. Never
// reconstruct this evidence from error text or a later order lookup.
export class ReductionClockRejection extends Error {
  constructor(readonly request: Record<string,string|number|boolean>,
      readonly synchronize: () => Promise<void>) {
    super("Binance 单腿减仓时间戳被拒绝 (-1021)");
  }
}

export async function settleClockRejection(db:Client, rejection:ReductionClockRejection,
    id:string, environment:string, symbol:string, size:number) {
  const leg=nativeReductionDispatch.getStore(), wire=rejection.request;
  if (!leg || leg.environment!==environment || !environment.startsWith("binance:") ||
      wire.newClientOrderId!==id || wire.symbol!==symbol+"USDT" || wire.type!=="MARKET" ||
      wire.positionSide!==leg.side.toUpperCase() || wire.side!==(size<0?"SELL":"BUY") ||
      wire.quantity!==Math.abs(size) || (size<0)!==(leg.side==="long")) return false;
  const now=new Date().toISOString();
  const proof=JSON.stringify({reason:"binance_reduction_clock_rejected",method:"POST",path:"/fapi/v1/order",
    httpStatus:400,code:-1021,clientOrderId:id,symbol:wire.symbol,side:wire.side,positionSide:wire.positionSide,
    quantity:wire.quantity,observedAt:now});
  const tx=await db.transaction("write");
  try {
    const result=await tx.execute({sql:`UPDATE quant_order_intents SET status='aborted',last_error=?,updated_at=?
      WHERE client_order_id=? AND environment=? AND action='close' AND order_id IS NULL
      AND status IN ('submitted','uncertain') AND json_extract(context_json,'$.nativeReductionId')=?
      AND json_extract(context_json,'$.position.position_uid')=?`,
      args:[proof,now,id,environment,leg.version.id,leg.positionUid]});
    if (!result.rowsAffected) throw Error("校时拒单与当前减仓意图不一致");
    // Invalidate other readers of the old target. A replacement target has
    // its own retry budget and must not be charged for this rejection.
    await tx.execute({sql:`UPDATE system_config SET value=json_set(value,'$.clockRejections',?),updated_at=?
      WHERE id=? AND key=? AND value=? AND updated_at=?`,
      args:[leg.clockRejections+1,now,...versionArgs(leg.version)]});
    await tx.commit();
  } finally { tx.close(); }
  return true;
}

export const currentReductionSql =
  "EXISTS (SELECT 1 FROM system_config WHERE id=? AND key=? AND value=? AND updated_at=?)";
export const versionArgs = (v: ReductionVersion) => [v.id,v.key,v.value,v.updatedAt];
export function pendingLegCloseSql(allowRevocation = false) {
  return `EXISTS (SELECT 1 FROM quant_order_intents
  WHERE environment=? AND action='close' AND status NOT IN ('completed','unfilled','aborted')
  ${allowRevocation ? "AND NOT (status='prepared' AND json_extract(context_json,'$.nativeReductionId') IS NOT NULL)" : ""}
  AND json_extract(context_json,'$.position.position_uid')=?)`;
}
