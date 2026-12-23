import type { Client } from "@libsql/client";
import type { Holding } from "./snapshot";
import { OrderNotSubmittedError } from "../services/orderSubmissionError";

type RiskBasis = Pick<Holding, "entry" | "side" | "stop" | "thesis">;

export function initialRiskDistance(p: RiskBasis) {
  const sign = p.side === "long" ? 1 : -1;
  const invalidAt = p.thesis?.invalidAt;
  for (const boundary of [invalidAt, p.stop]) {
    if (boundary && Number.isFinite(boundary) && boundary > 0) {
      const distance = sign * (p.entry - boundary);
      if (distance > 0) return distance;
    }
  }
  return 0;
}

// Use the price available to exit the original holding, never the add price.
export function assertWinningAdd(p: RiskBasis, bid: number, ask: number, minR = 1) {
  const risk = initialRiskDistance(p) * Math.max(1, minR);
  if (!(bid > 0 && ask >= bid && Number.isFinite(ask) && p.entry > 0 && Number.isFinite(p.entry)))
    throw new OrderNotSubmittedError("price_changed");
  if (!(risk > 0) || (p.side === "long" ? bid < p.entry + risk : ask > p.entry - risk))
    throw new OrderNotSubmittedError(minR > 1 ? "add_profit_below_threshold" : "add_profit_below_1r");
}

// The pending-order view drops completed orders. Bind evidence to the exact
// account, addition intent, exchange order and original logical holding.
export async function additionEvidence(db: Pick<Client,"execute">, env: string, uid: string, intentId: string) {
  const rows = (await db.execute({
    sql: `SELECT i.status,i.order_id,i.symbol,json_extract(i.context_json,'$.position.side') AS side,
          json_extract(i.context_json,'$.positionAddition.tightenStopLoss') AS stop,
          t.quantity,t.price,t.fee
      FROM quant_order_intents i LEFT JOIN trades t
        ON t.order_id=i.order_id AND t.position_uid=? AND t.symbol=i.symbol
        AND t.side=json_extract(i.context_json,'$.position.side') AND t.type='open' AND t.status='filled'
      WHERE i.environment=? AND i.client_order_id=? AND i.action='open'
        AND json_extract(i.context_json,'$.position.position_uid')=?
        AND json_extract(i.context_json,'$.positionAddition.reason')='portfolio_add' LIMIT 2`,
    args:[uid,env,intentId,uid],
  })).rows;
  if (rows.length !== 1) return;
  const r = rows[0];
  const fill = r.order_id && Number(r.quantity)>0 && Number(r.price)>0
    ? {state:"filled", orderId:String(r.order_id), quantity:Number(r.quantity), price:Number(r.price), fee:r.fee}
    : undefined;
  return {status:String(r.status),orderId:r.order_id,side:r.side,symbol:r.symbol,stop:Number(r.stop),fill};
}
