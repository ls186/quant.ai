import type { Client } from "@libsql/client";
import { evaluateAccountSafetySnapshot,type AccountSafetySnapshot,type AccountSafetyReason } from "./accountSafetyMath";
import { valuePaperAccount,paperAccountHash,type PaperAccountValuationInput } from "./paperAccountValuation";
import { preparePaperAccountReplay } from "./paperReplay";

export const PAPER_ACCOUNT_SQL=[
  `CREATE TABLE IF NOT EXISTS quant_paper_account_observations (
    source TEXT NOT NULL, revision INTEGER NOT NULL, observed_at INTEGER NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY(source,revision), UNIQUE(source,observed_at))`,
  `CREATE TRIGGER IF NOT EXISTS quant_paper_account_no_update BEFORE UPDATE ON quant_paper_account_observations
    BEGIN SELECT RAISE(ABORT,'Paper account history is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_paper_account_no_delete BEFORE DELETE ON quant_paper_account_observations
    BEGIN SELECT RAISE(ABORT,'Paper account history must be retained'); END`,
  `CREATE TRIGGER IF NOT EXISTS quant_paper_account_no_replace BEFORE INSERT ON quant_paper_account_observations
    WHEN EXISTS(SELECT 1 FROM quant_paper_account_observations WHERE rowid=NEW.rowid OR
      (source=NEW.source AND (revision=NEW.revision OR observed_at=NEW.observed_at)))
    BEGIN SELECT RAISE(ABORT,'Paper account history cannot be replaced'); END`,
];
export type PaperAccountRecord={protocol:1;source:string;revision:number;observedAt:number;initialEquity:number;peakEquity:number;
  valuation:Awaited<ReturnType<typeof valuePaperAccount>>;policy:AccountSafetySnapshot["policy"];
  decision:ReturnType<typeof evaluateAccountSafetySnapshot>;
  halt:{reason:AccountSafetyReason;triggeredAt:number;revision:number}|null;previousDigest:string|null;digest:string};

export async function recordPaperAccountObservation(db:Client,input:PaperAccountValuationInput,policy:AccountSafetySnapshot["policy"],
  assertContext?:(reader:Pick<Client,"execute">)=>Promise<void>) {
  await preparePaperAccountReplay(db,input.source);
  return commitPaperAccountObservation(db,input,policy,assertContext);
}

/** Requires the prepared exit history to match the transaction. A rebound
 * or config change cannot erase an existing halt or alter initial capital. */
export async function commitPaperAccountObservation(db:Client,input:PaperAccountValuationInput,policy:AccountSafetySnapshot["policy"],
  assertContext?:(reader:Pick<Client,"execute">)=>Promise<void>) {
  const tx=await db.transaction("write");
  try {
    await assertContext?.(tx);
    const previousRow=(await tx.execute({sql:"SELECT * FROM quant_paper_account_observations WHERE source=? ORDER BY revision DESC LIMIT 1",args:[input.source]})).rows[0];
    const previous:PaperAccountRecord|null=previousRow?JSON.parse(String(previousRow.payload)):null;
    if(previous) {
      const {digest,...body}=previous;
      if(paperAccountHash(body)!==digest||previous.source!==input.source||previous.revision!==Number(previousRow!.revision)||previous.observedAt!==Number(previousRow!.observed_at))
        throw new Error("纸面账户前序证据损坏");
      if(previous.initialEquity!==input.initialEquity)throw new Error("纸面账户初始资金不能在已有历史中改变");
      if(input.observedAt<=previous.observedAt)throw new Error("纸面账户观察时钟必须递增");
    }
    const valuation=await valuePaperAccount(tx,input,input.observedAt,"commit");
    const decision=evaluateAccountSafetySnapshot({protocol:1,currentEquity:valuation.currentEquity,initialEquity:input.initialEquity,
      peakEquity:previous?.peakEquity??input.initialEquity,policy});
    const revision=(previous?.revision??0)+1;
    const halt=previous?.halt??(decision.selected?{reason:decision.selected,triggeredAt:input.observedAt,revision}:null);
    const body={protocol:1 as const,source:input.source,revision,observedAt:input.observedAt,initialEquity:input.initialEquity,
      peakEquity:decision.peakEquity,valuation,policy,decision,halt,previousDigest:previous?.digest??null};
    const record:PaperAccountRecord={...body,digest:paperAccountHash(body)};
    await assertContext?.(tx);
    await tx.execute({sql:"INSERT INTO quant_paper_account_observations VALUES(?,?,?,?)",
      args:[record.source,revision,record.observedAt,JSON.stringify(record)]});
    await tx.commit();return record;
  }catch(error){await tx.rollback();throw error;}finally{tx.close();}
}

/** A saved halt remains authoritative even when fresh valuation is unavailable. */
export async function readPaperAccountHalt(db:Pick<Client,"execute">,source:string) {
  const row=(await db.execute({sql:"SELECT * FROM quant_paper_account_observations WHERE source=? ORDER BY revision DESC LIMIT 1",args:[source]})).rows[0];
  if(!row)return null;
  const record:PaperAccountRecord=JSON.parse(String(row.payload));
  const {digest,...body}=record;
  if(record.protocol!==1||record.source!==source||record.revision!==Number(row.revision)||record.observedAt!==Number(row.observed_at)||
    paperAccountHash(body)!==digest)throw new Error("纸面账户熔断证据损坏");
  return record.halt;
}

/** Recompute account arithmetic/state from captured audited valuations; no market requests. */
export function replayPaperAccountRecords(records:PaperAccountRecord[]) {
  let previous:PaperAccountRecord|undefined;
  for(const r of records) {
    const {digest,...body}=r,{digest:valuationDigest,...valuation}=r.valuation;
    if(r.protocol!==1||r.revision!==(previous?.revision??0)+1||r.previousDigest!==(previous?.digest??null)||
      r.source!==valuation.source||r.initialEquity!==valuation.initialEquity||r.observedAt!==valuation.observedAt||
      (previous&&(r.source!==previous.source||r.initialEquity!==previous.initialEquity||r.observedAt<=previous.observedAt))||
      paperAccountHash(body)!==digest||paperAccountHash(valuation)!==valuationDigest)throw new Error("纸面账户记录链不一致");
    const sum=(key:string)=>valuation.positions.reduce((n,p)=>n+Number(p[key]),0);
    const realized=sum("realizedPnl"),gross=sum("unrealizedGross"),fee=sum("remainingEntryFee"),funding=sum("fundingCash");
    const balance=r.initialEquity+realized-fee+funding;
    if(![realized,gross,fee,funding,balance].every(Number.isFinite)||realized!==valuation.realizedPnl||gross!==valuation.unrealizedGross||
      fee!==valuation.remainingEntryFee||funding!==valuation.fundingCash||balance!==valuation.balance||balance+gross!==valuation.currentEquity)
      throw new Error("纸面账户权益不能重算");
    const decision=evaluateAccountSafetySnapshot({protocol:1,currentEquity:valuation.currentEquity,initialEquity:r.initialEquity,
      peakEquity:previous?.peakEquity??r.initialEquity,policy:r.policy});
    const halt=previous?.halt??(decision.selected?{reason:decision.selected,triggeredAt:r.observedAt,revision:r.revision}:null);
    if(r.peakEquity!==decision.peakEquity||paperAccountHash(decision)!==paperAccountHash(r.decision)||paperAccountHash(halt)!==paperAccountHash(r.halt))
      throw new Error("纸面账户峰值或熔断不能重算");
    previous=r;
  }
  return {verified:records.length>0,observations:records.length,source:previous?.source??null,halt:previous?.halt??null,
    digest:previous?.digest??null,limitations:["recorded_valuation_replay_requires_retained_position_and_funding_ledgers"]};
}
