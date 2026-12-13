import type { Client } from "@libsql/client";
import { createHash } from "node:crypto";
import { assertMarkPriceObservation,type MarkPriceObservation } from "../services/markPriceObservation";
import { replayExitObservations } from "./exitObservationReplay";
import { auditPaperFundingAtObservation } from "./paperExitFundingAudit";

export const paperAccountHash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type PaperAccountValuationInput={source:string;initialEquity:number;observedAt:number;marks:MarkPriceObservation[]};

/** Caller owns one DB snapshot. No live account history, exchange queries or writes. */
export async function valuePaperAccount(db:Pick<Client,"execute">,input:PaperAccountValuationInput) {
  const {source,initialEquity,observedAt:now}=input;
  const maxFundingAge=Number(process.env.QUANT_PAPER_FUNDING_MAX_AGE_SECONDS??120)*1000;
  if(!/^(binance|okx|gate):(live|testnet)$/.test(source)||!Number.isFinite(initialEquity)||initialEquity<=0||
    !Number.isSafeInteger(now)||now<=0||!Number.isSafeInteger(maxFundingAge/1000)||maxFundingAge<1000||maxFundingAge>120000)
    throw new Error("纸面账户身份、初始资金、时钟或资金费时效无效");
  const marks=new Map<string,MarkPriceObservation>();
  for(const mark of input.marks) {
    assertMarkPriceObservation(mark,mark.contract,source,now);
    if(marks.has(mark.contract))throw new Error("纸面账户重复标记价");
    marks.set(mark.contract,mark);
  }
  const rows=(await db.execute(`SELECT p.*,e.payload AS entry_payload,
    EXISTS(SELECT 1 FROM quant_paper_exit_observations o WHERE o.position_id=p.id) AS has_exit_observation,
    CASE p.status
      WHEN 'open' THEN EXISTS(SELECT 1 FROM quant_paper_funding_coverage f WHERE f.position_id=p.id)
      WHEN 'closed' THEN EXISTS(SELECT 1 FROM quant_paper_funding_audits f WHERE f.position_id=p.id)
      ELSE 1
    END AS has_funding_proof
    FROM quant_paper_positions p
    LEFT JOIN quant_events e ON e.id=p.id ORDER BY p.id LIMIT 10001`)).rows;
  if(rows.length>10000)throw new Error("纸面账户持仓历史超出读取上限");
  const scoped: Array<{ row: typeof rows[number]; entry: unknown }> = [];
  // A single missing proof invalidates the entire observation. Detect it before
  // replaying any of this account's historical exit sequences.
  for(const p of rows) {
    const entry=JSON.parse(String(p.entry_payload??"null")),origin=entry?.simulation?.source;
    if(typeof origin!=="string"||!/^(binance|okx|gate):(live|testnet)$/.test(origin))throw new Error("纸面账户存在来源不可归属的历史持仓");
    if(origin!==source)continue;
    if(Number(p.has_exit_observation)!==1)throw new Error("纸面账户退出或盈亏证据不完整");
    if(Number(p.has_funding_proof)!==1)throw new Error("纸面账户缺少资金费证明");
    scoped.push({row:p,entry});
  }
  const positions:any[]=[];let observationsRead=0;
  for(const {row:p,entry} of scoped) {
    const open=p.status==="open",opened=Number(p.opened_at),quantity=Number(p.quantity),price=Number(p.entry),feeBps=Number(p.fee_bps),margin=Number(p.margin);
    if(!["open","closed"].includes(String(p.status))||!["long","short"].includes(String(p.side))||
      !Number.isSafeInteger(opened)||opened<=0||opened>now||
      ![price,quantity,margin].every(n=>Number.isFinite(n)&&n>0)||!Number.isFinite(feeBps)||feeBps<0||
      (!open&&(!Number.isSafeInteger(Number(p.closed_at))||Number(p.closed_at)>now)))throw new Error("纸面账户持仓基础无效");
    const events=(await db.execute({sql:"SELECT * FROM quant_paper_exit_observations WHERE position_id=? ORDER BY revision LIMIT 100001",args:[p.id]})).rows as any[];
    observationsRead+=events.length;
    if(observationsRead>1000000)throw new Error("纸面账户事件总量超出读取上限");
    const replay=replayExitObservations(events,100000);
    if(!replay.verified||replay.positions!==1||replay.closedPositions!==(open?0:1)||replay.netPnl!==Number(p.pnl??0))throw new Error("纸面账户退出或盈亏证据不完整");
    const decoded=events.map(r=>JSON.parse(String(r.payload))),first=decoded[0],last=decoded.at(-1)!;
    const remaining=last.settlement?.remaining??last.event.quantity;
    if((open?remaining:first.event.quantity)!==quantity||decoded.some(e=>e.event.positionId!==p.id||e.event.entry!==price||e.event.openedAt!==opened||e.event.side!==p.side||e.event.observedAt>now||e.quote.feeBps!==feeBps)||
      (!open&&Number(p.closed_at)!==last.event.observedAt))throw new Error("纸面账户持仓与退出序列不一致");
    const saved=(await db.execute({sql:open?
      "SELECT through,payload,snapshot FROM quant_paper_funding_coverage WHERE position_id=? ORDER BY through DESC LIMIT 1":
      "SELECT through,payload,snapshot FROM quant_paper_funding_audits WHERE position_id=?",args:[p.id]})).rows[0];
    if(!saved)throw new Error("纸面账户缺少资金费证明");
    const through=Number(saved.through),proof=JSON.parse(String(saved.payload));
    if(!Number.isSafeInteger(through)||through<opened||through>now||(open?now-through>maxFundingAge:through!==Number(p.closed_at)))
      throw new Error("纸面账户资金费证明过期或时间不一致");
    const prefix=events.filter(r=>Number(r.observed_at)<=through),prefixLast=prefix.length?JSON.parse(String(prefix.at(-1)!.payload)):undefined;
    if(!prefixLast||prefixLast.event.observedAt!==through)throw new Error("纸面账户资金费截点缺少退出观察");
    const prefixPnl=prefix.reduce((sum,r)=>sum+(JSON.parse(String(r.payload)).settlement?.pnl??0),0);
    const prefixQuantity=prefixLast.settlement?.remaining??prefixLast.event.quantity;
    const funding=auditPaperFundingAtObservation({...p,pnl:open?prefixPnl:p.pnl,quantity:open?prefixQuantity:p.quantity} as any,
      prefix,JSON.parse(String(saved.snapshot)),100000);
    if(proof.runtimeBudgetPaymentsRecorded!==true||proof.verified!==true||proof.positionId!==p.id||proof.source!==source||
      proof.from!==funding.from||proof.through!==funding.through||proof.contract!==funding.contract||
      proof.exitEvidenceDigest!==funding.exitEvidenceDigest||proof.fundingDigest!==funding.fundingDigest||
      paperAccountHash(proof.cashFlows)!==paperAccountHash(funding.cashFlows))throw new Error("纸面账户资金费证明不能重现");
    const cash=(await db.execute({sql:"SELECT timestamp,rate_type,amount,payload FROM quant_paper_funding_cash WHERE position_id=? ORDER BY timestamp,rate_type LIMIT 20001",args:[p.id]})).rows;
    if(cash.length>20000||cash.length!==funding.cashFlows.length||cash.some((r,i)=>{
      const f=funding.cashFlows[i];return Number(r.timestamp)!==f.at||r.rate_type!==f.rateType||Number(r.amount)!==f.cash||r.payload!==JSON.stringify(f);
    }))throw new Error("纸面账户资金费现金账不一致");
    const mark=open?marks.get(`${p.symbol}_USDT`):undefined;
    if(open&&!mark)throw new Error("纸面账户未平仓缺少独立标记价");
    const gross=open?(mark!.price-price)*(p.side==="long"?1:-1)*remaining:0;
    // Closed-leg P&L already includes its allocated entry fee. Charge only the still-open allocation here.
    const remainingEntryFee=open?price*remaining*feeBps/10000:0;
    positions.push({id:String(p.id),symbol:String(p.symbol),side:String(p.side),status:String(p.status),remaining:open?remaining:0,
      margin:open?margin:0,realizedPnl:replay.netPnl!,unrealizedGross:gross,remainingEntryFee,fundingCash:funding.fundingCash,fundingThrough:through,
      ...(mark?{mark}:{}),exitDigest:replay.evidenceDigest,fundingDigest:funding.fundingDigest,entryDigest:paperAccountHash(entry)});
  }
  const sum=(key:string)=>positions.reduce((n,p)=>n+p[key],0);
  const realizedPnl=sum("realizedPnl"),unrealizedGross=sum("unrealizedGross"),remainingEntryFee=sum("remainingEntryFee"),fundingCash=sum("fundingCash");
  const balance=initialEquity+realizedPnl-remainingEntryFee+fundingCash,currentEquity=balance+unrealizedGross;
  if(![balance,currentEquity,realizedPnl,unrealizedGross,remainingEntryFee,fundingCash].every(Number.isFinite))throw new Error("纸面账户权益汇总溢出");
  const valuation={protocol:1 as const,source,initialEquity,observedAt:now,balance,currentEquity,realizedPnl,unrealizedGross,
    remainingEntryFee,fundingCash,positions,fundingMaxAgeMs:maxFundingAge,observationsRead,
    limitations:["historical_funding_is_not_actual_account_attribution","funding_coverage_has_bounded_delay","valuation_excludes_future_close_fees"]};
  return {...valuation,digest:paperAccountHash(valuation)};
}
