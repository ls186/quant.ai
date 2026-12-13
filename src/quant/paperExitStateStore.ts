import { simulateExitFill, type PaperExitQuote } from "./exitFillSimulation";
export type { PaperExitQuote } from "./exitFillSimulation";
import type { Client } from "@libsql/client";
import { advanceExitEvent, initialExitEventState, type ExitEvent, type ExitEventState } from "./exitEventState";

export const PAPER_EXIT_STATE_SQL = `CREATE TABLE IF NOT EXISTS quant_paper_exit_state (
  position_id TEXT PRIMARY KEY, state_json TEXT NOT NULL, revision INTEGER NOT NULL, observed_at INTEGER NOT NULL)`;
export const PAPER_EXIT_OBSERVATION_SQL = `CREATE TABLE IF NOT EXISTS quant_paper_exit_observations (
  position_id TEXT NOT NULL, revision INTEGER NOT NULL, observed_at INTEGER NOT NULL, payload TEXT NOT NULL,
  PRIMARY KEY(position_id,revision))`;

export const PAPER_EXIT_FILLS_SQL = `CREATE TABLE IF NOT EXISTS quant_paper_exit_fills (
  position_id TEXT NOT NULL, revision INTEGER NOT NULL, observed_at INTEGER NOT NULL,
  original_quantity REAL NOT NULL, quantity REAL NOT NULL, gross_pnl REAL NOT NULL,
  entry_fee REAL NOT NULL, exit_fee REAL NOT NULL, reason TEXT NOT NULL,
  PRIMARY KEY(position_id,revision))`;
/** Quotes/config are captured before this transaction. No network or LLM waits inside the write lock. */
export async function applyPaperExitEvent(db: Client, event: ExitEvent, quote: PaperExitQuote, assertCurrent?: () => void) {
  if(!Number.isFinite(quote.exit)||quote.exit<=0||!Number.isFinite(quote.feeBps)||quote.feeBps<0)
    throw new Error("纸面结算报价或费用无效");
  const tx=await db.transaction("write");
  try {
    const p=(await tx.execute({sql:"SELECT * FROM quant_paper_positions WHERE id=?",args:[event.positionId]})).rows[0];
    if(!p||p.status!=="open") {await tx.rollback();return {applied:false as const};}
    if(Number(p.opened_at)!==event.openedAt || Number(p.entry)!==event.entry || Number(p.quantity)!==event.quantity || p.side!==event.side)
      throw new Error("纸面退出仓位基础已变化");
    if(event.priceEvidence) {
      const entry=(await tx.execute({sql:"SELECT payload FROM quant_events WHERE id=?",args:[event.positionId]})).rows[0];
      const source=entry?JSON.parse(String(entry.payload)).simulation?.source:undefined;
      if(event.priceEvidence.contract!==`${p.symbol}_USDT`||(source&&source!==event.priceEvidence.source))throw new Error("纸面退出价格证据与开仓身份不一致");
    }
    const stored=(await tx.execute({sql:"SELECT * FROM quant_paper_exit_state WHERE position_id=?",args:[event.positionId]})).rows[0];
    if(stored && Number.isSafeInteger(Number(stored.observed_at)) && event.observedAt<=Number(stored.observed_at)) {
      await tx.rollback();return {applied:false as const};
    }
    let previous:ExitEventState;
    let result:ReturnType<typeof advanceExitEvent>;
    try {
      previous=stored?JSON.parse(String(stored.state_json)):initialExitEventState(event.positionId,event.openedAt);
      result=advanceExitEvent(previous,event);
    } catch(error) {
      // Corrupt optional monitor state cannot suppress an independently verifiable fixed/account exit.
      previous=initialExitEventState(event.positionId,event.openedAt);
      result=advanceExitEvent(previous,{...event,soft:undefined,dynamic:undefined});
      if(!result.selected)throw error;
      result.coverage.limitations.push("monitor_state_unreadable_fixed_exit_only");
    }
    // A slower concurrent observer must not move state backwards or count one observation twice.
    if(event.observedAt<=previous.lastObservedAt) {await tx.rollback();return {applied:false as const};}
    assertCurrent?.();
    const {state,settlement}=simulateExitFill(result,event,quote);
    if(result.selected && settlement) {
        const requested=result.selected;
        const {quantity,fee,pnl,remaining,grossPnl,entryFee,exitFee}=settlement;
        const fills=(await tx.execute({sql:"SELECT MAX(original_quantity) AS original_quantity FROM quant_paper_exit_fills WHERE position_id=?",args:[event.positionId]})).rows[0];
        const originalQuantity=fills.original_quantity===null?event.quantity:Number(fills.original_quantity);
        const cumulativePnl=Number(p.pnl??0)+pnl;
        const closed=remaining===0;
        await tx.execute({sql:"UPDATE quant_paper_positions SET status=?,quantity=?,margin=?,pnl=?,closed_at=? WHERE id=? AND status='open'",
          args:[closed?"closed":"open",closed?originalQuantity:remaining,Number(p.margin)*(closed?originalQuantity:remaining)/event.quantity,cumulativePnl,closed?event.observedAt:null,event.positionId]});
        await tx.execute({sql:"INSERT INTO quant_paper_exit_fills(position_id,revision,observed_at,original_quantity,quantity,gross_pnl,entry_fee,exit_fee,reason) VALUES(?,?,?,?,?,?,?,?,?)",
          args:[event.positionId,Number(stored?.revision??0)+1,event.observedAt,originalQuantity,quantity,grossPnl,entryFee,exitFee,requested.reason]});
        await tx.execute({sql:"INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,0,'paper',?,?,?,?)",
          args:[closed?`exit:${event.positionId}`:`partial:${event.positionId}:${Number(stored?.revision??0)+1}`,p.symbol,p.strategy,closed?"closed":"partial_closed",requested.reason,JSON.stringify({positionId:event.positionId,
            entry:event.entry,exit:quote.exit,quantity,fee,pnl,cumulativePnl,remaining,originalQuantity,stop:p.stop,target:p.target,exitPolicy:event.policy,
            candidates:result.candidates,coverage:result.coverage,priceSource:event.priceSource}),new Date(event.observedAt).toISOString()]});
    }
    await tx.execute({sql:"INSERT INTO quant_paper_exit_state(position_id,state_json,revision,observed_at) VALUES(?,?,1,?) ON CONFLICT(position_id) DO UPDATE SET state_json=excluded.state_json,revision=quant_paper_exit_state.revision+1,observed_at=excluded.observed_at",
      args:[event.positionId,JSON.stringify(state),event.observedAt]});
    await tx.execute({sql:"INSERT INTO quant_paper_exit_observations(position_id,revision,observed_at,payload) SELECT position_id,revision,observed_at,? FROM quant_paper_exit_state WHERE position_id=?",
      args:[JSON.stringify({event,quote,before:previous,after:state,candidates:result.candidates,selected:result.selected??null,coverage:result.coverage,settlement:settlement??null}),event.positionId]});
    assertCurrent?.();
    await tx.commit();
    return {applied:true as const,result,settlement};
  } catch(error) {await tx.rollback();throw error;} finally {tx.close();}
}
