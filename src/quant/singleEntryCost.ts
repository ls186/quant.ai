import type { Client } from '@libsql/client';

// Only a single identified opening can use proportional allocation. Mixed
// lots are handled by the position-pool ledger, not this reconciliation path.
export async function singleEntryCost(db:Pick<Client,'execute'>, position:Record<string,unknown>, quantity:number) {
  const {position_uid,entry_order_id,symbol,side,opened_strategy}=position;
  if (!position_uid || !entry_order_id || !['portfolio','midterm_4h_ema20_gtx','llm_resting_limit'].includes(String(opened_strategy))) return;
  const rows=(await db.execute({
    sql:`SELECT type,order_id,quantity,fee FROM trades WHERE position_uid=? AND symbol=? AND side=?
      AND status IN ('filled','partially_filled')`,
    args:[String(position_uid),String(symbol),String(side)],
  })).rows;
  const entries=rows.filter(r=>r.type==='open');
  const closed=rows.filter(r=>r.type==='close').reduce((n,r)=>n+Number(r.quantity),0);
  const entry=entries[0];
  if (entries.length!==1 || entry.order_id!==String(entry_order_id) || !Number.isFinite(entry.fee) ||
      !Number.isFinite(entry.quantity) || !(Number(entry.quantity)>0) ||
      !(quantity>0 && closed>=0 && closed+quantity<=Number(entry.quantity)+1e-9)) return;
  return {quantity:Number(entry.quantity),fee:Number(entry.fee)};
}
