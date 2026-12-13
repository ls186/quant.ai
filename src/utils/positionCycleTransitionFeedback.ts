import type { Client } from "@libsql/client";

type Executor = Pick<Client, "execute">;
const near = (a: number, b: number) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a-b) <= Math.max(1e-10, Math.abs(b)*1e-9);
const numeric = (value: unknown) => value !== null && value !== undefined && String(value).trim() !== "" && Number.isFinite(Number(value));

async function lifecycle(db: Executor, positionUid: string, symbol: string, side: string) {
  const trades = (await db.execute({ sql: "SELECT * FROM trades WHERE position_uid=? AND status='filled' ORDER BY timestamp,order_id,id", args: [positionUid] })).rows;
  const opens = trades.filter(row => row.type === "open"), closes = trades.filter(row => row.type === "close");
  if (!opens.length || trades.some(row => row.symbol !== symbol || row.side !== side || !["open","close"].includes(String(row.type)) ||
      !numeric(row.quantity) || Number(row.quantity)<=0 || !row.order_id || !Number.isFinite(Date.parse(String(row.timestamp)))) ||
      new Set(trades.map(row => `${row.type}:${row.order_id}`)).size !== trades.length ||
      closes.some(row => !numeric(row.pnl) || !numeric(row.fee)))
    throw new Error("周期关系反馈缺少唯一、完整的开平仓账本");
  const opened = opens.reduce((sum,row)=>sum+Number(row.quantity),0), closed = closes.reduce((sum,row)=>sum+Number(row.quantity),0);
  const current = (await db.execute({sql:"SELECT symbol,side,quantity FROM positions WHERE position_uid=?",args:[positionUid]})).rows;
  if (current.length>1 || current.some(row=>row.symbol!==symbol || row.side!==side || !numeric(row.quantity) || Number(row.quantity)<0))
    throw new Error("周期关系反馈与当前逻辑仓归属不一致");
  const remaining = current.length ? Number(current[0].quantity) : 0;
  if (closed > opened && !near(closed,opened) || !near(opened-closed,remaining))
    throw new Error("周期关系反馈的累计成交与剩余仓位不一致");
  return { closed: remaining===0 && closes.length>0, quantity:opened, closedQuantity:closed, remaining,
    realizedPnl:closes.reduce((sum,row)=>sum+Number(row.pnl),0), fee:closes.reduce((sum,row)=>sum+Number(row.fee),0),
    orderIds:closes.map(row=>String(row.order_id)),
    lastCloseAt:closes.length ? new Date(Math.max(...closes.map(row=>Date.parse(String(row.timestamp))))).toISOString() : null,
    source:"trade_ledger", fundingIncluded:false };
}

/** Caller supplies its transaction after updating the position. Never infer closure from a tool result. */
export async function settlePositionCycleTransitionFeedback(db: Executor, positionUid: string): Promise<number> {
  const table = await db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='position_cycle_transitions'");
  if (!table.rows.length) return 0;
  const rows = (await db.execute({sql:"SELECT * FROM position_cycle_transitions WHERE source_position_uid=? OR target_position_uid=?",args:[positionUid,positionUid]})).rows;
  let changed = 0;
  for (const row of rows) {
    if (row.source_position_uid===row.target_position_uid || !["long","short"].includes(String(row.side)) ||
        !["upgrade_transition","opposite_hedge"].includes(String(row.relation_type))) throw new Error("周期关系方向或来源身份无效");
    const target = row.target_position_uid===positionUid;
    const side = target || row.relation_type!=="opposite_hedge" ? String(row.side) : row.side==="long" ? "short" : "long";
    const state = await lifecycle(db,positionUid,String(row.symbol),side);
    const metadata = JSON.parse(String(row.metadata_json || "{}"));
    if (!metadata || Array.isArray(metadata) || typeof metadata!=="object") throw new Error("周期关系原始上下文格式无效");
    let status = String(row.status), pnl = row.realized_pnl, completedAt = row.completed_at;
    if (target) {
      if (row.status==="closed_feedback" && metadata.targetFeedback && JSON.stringify(metadata.targetFeedback)!==JSON.stringify(state))
        throw new Error("周期关系终态反馈与已记账成交不一致");
      if (row.status==="closed_feedback" && !state.closed) throw new Error("周期关系目标仓终态不能回退为持仓中");
      metadata.targetFeedback = state;
      if (state.closed) { status="closed_feedback"; pnl=state.realizedPnl; completedAt=state.lastCloseAt; }
    } else {
      const baseline = Number(metadata.sourceQuantityAtOpen);
      const reductionPercent = numeric(metadata.sourceQuantityAtOpen) && baseline>0 && state.remaining<=baseline
        ? (baseline-state.remaining)/baseline*100 : null;
      metadata.sourceFeedback = {...state, reductionPercent};
      if (status!=="closed_feedback") {
        if (state.closed) status="source_closed";
        else if (row.relation_type==="upgrade_transition" && reductionPercent!==null && numeric(row.suggested_source_reduce_percent) &&
            Number(row.suggested_source_reduce_percent)>0 && reductionPercent+1e-8>=Number(row.suggested_source_reduce_percent)) status="source_reduced";
      }
    }
    const json = JSON.stringify(metadata);
    if (json===row.metadata_json && status===row.status && pnl===row.realized_pnl && completedAt===row.completed_at) continue;
    const updated = await db.execute({sql:"UPDATE position_cycle_transitions SET status=?,realized_pnl=?,metadata_json=?,updated_at=?,completed_at=? WHERE id=? AND status=? AND metadata_json=?",
      args:[status,pnl,json,new Date().toISOString(),completedAt,row.id,row.status,row.metadata_json]});
    if (updated.rowsAffected!==1) throw new Error("周期关系反馈写入期间状态已变化");
    changed++;
  }
  return changed;
}

export async function recordPositionCycleTransitionFeedback(input: {positionUid?:string|null;client:Client}): Promise<number> {
  if (!input.positionUid) return 0;
  const tx = await input.client.transaction("write");
  try {
    const changed = await settlePositionCycleTransitionFeedback(tx,input.positionUid);
    await tx.commit(); return changed;
  } finally {tx.close();}
}
