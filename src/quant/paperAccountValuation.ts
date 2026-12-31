import type { Client, Row } from "@libsql/client";
import { createHash } from "node:crypto";
import { assertMarkPriceObservation,type MarkPriceObservation } from "../services/markPriceObservation";
import { replayExitObservations } from "./exitObservationReplay";
import { auditPaperFundingAtObservation } from "./paperExitFundingAudit";

export const paperAccountHash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type PaperAccountValuationInput={source:string;initialEquity:number;observedAt:number;marks:MarkPriceObservation[]};

type VerifiedHistory = Readonly<{
  remaining: number;
  realizedPnl: number;
  exitDigest: string;
  fundingCash: number;
  fundingDigest: string;
}>;

// Process-local and bounded by the maximum position scan. Retain only scalars, never DB rows,
// mark prices, account totals, or objects returned to a caller. All inputs are re-read in its snapshot.
const closedHistories = new Map<string, VerifiedHistory>();
const MAX_POSITIONS = 10000;
const MAX_EVENTS = 100000;

function closedHistoryKey(source: string, p: Row, events: Row[], saved: Row, cash: Row[]) {
  const hash = createHash("sha256");
  // Typed JSON tuples preserve field boundaries. Fall back to full verification for other SQL types.
  function append(...values: unknown[]) {
    if (values.some(v => v !== null && typeof v !== "string" && !Number.isFinite(v))) return false;
    hash.update(JSON.stringify(values));
    return true;
  }
  if (!append(source, p.id, p.symbol, p.side, p.status, p.entry, p.quantity, p.margin, p.pnl, p.fee_bps,
    p.opened_at, p.closed_at, p.strategy, p.stop, p.target, p.expires_at, p.slippage_bps, p.entry_payload,
    saved.source, saved.through, saved.payload, saved.snapshot,
    events.length, cash.length)) return;
  for (const row of events) {
    // Frame the raw text in UTF-16 code units so order and exact contents survive without JSON parsing.
    if (typeof row.payload !== "string" || !append(row.position_id, row.revision, row.observed_at, row.payload.length)) return;
    hash.update(row.payload, "utf16le");
  }
  for (const row of cash) {
    if (!append(row.timestamp, row.rate_type, row.amount, row.payload)) return;
  }
  return hash.digest("hex");
}

function verifyHistory(source: string, p: Row, events: Row[], saved: Row, cash: Row[], now: number): VerifiedHistory {
  const open = p.status === "open", through = Number(saved.through);
  // A verified closed sequence is strictly chronological and ends at closed_at.
  // The caller checks closed_at <= now and the exact funding cutoff before every lookup.
  const key = p.status === "closed" ? closedHistoryKey(source, p, events, saved, cash) : undefined;
  const cached = key && closedHistories.get(key);
  if (cached) return cached;

  // Decoded rows are private to this call. Both the exit reducer and the funding audit accept decoded evidence.
  const decoded = events.map(row => {
    try {
      const payload = JSON.parse(String(row.payload));
      if (!payload?.event || !payload.quote) throw new Error();
      return {position_id: row.position_id, revision: row.revision, observed_at: row.observed_at, payload};
    } catch {
      throw new Error("纸面账户退出或盈亏证据不完整");
    }
  });
  const first = decoded[0].payload, last = decoded.at(-1)!.payload;
  const remaining = last.settlement?.remaining ?? last.event.quantity;
  if ((open ? remaining : first.event.quantity) !== Number(p.quantity) ||
    decoded.some(({payload: {event, quote}}) => event.positionId !== p.id || event.entry !== Number(p.entry) ||
      event.openedAt !== Number(p.opened_at) || event.side !== p.side || event.observedAt > now || quote.feeBps !== Number(p.fee_bps)) ||
    (!open && Number(p.closed_at) !== last.event.observedAt)) throw new Error("纸面账户持仓与退出序列不一致");

  // Funding replays and verifies the full sequence when its cutoff is the last observation.
  // With a shorter open-position prefix, independently replay the complete ledger including the uncovered tail.
  const prefix = open ? decoded.filter(r => Number(r.observed_at) <= through) : decoded;
  const tail = prefix.at(-1)?.payload;
  if (!tail || tail.event.observedAt !== through) throw new Error("纸面账户资金费截点缺少退出观察");
  const full = prefix.length === decoded.length ? undefined : replayExitObservations(decoded, MAX_EVENTS);
  if (full && (!full.verified || full.positions !== 1 || full.closedPositions !== 0))
    throw new Error("纸面账户退出或盈亏证据不完整");
  const funding = auditPaperFundingAtObservation({
    id: p.id, symbol: p.symbol, side: p.side, status: p.status, entry: p.entry, entry_payload: p.entry_payload,
    opened_at: p.opened_at, closed_at: p.closed_at,
    quantity: open ? tail.settlement?.remaining ?? tail.event.quantity : p.quantity,
    pnl: open ? prefix.reduce((sum, r) => sum + (r.payload.settlement?.pnl ?? 0), 0) : p.pnl,
  }, prefix, JSON.parse(String(saved.snapshot)), MAX_EVENTS);
  const realizedPnl = full ? full.netPnl : funding.originalPnl;
  const exitDigest = full ? full.evidenceDigest : funding.exitEvidenceDigest;
  if (realizedPnl !== Number(p.pnl ?? 0) || !exitDigest) throw new Error("纸面账户退出或盈亏证据不完整");

  const proof = JSON.parse(String(saved.payload));
  if (proof.runtimeBudgetPaymentsRecorded !== true || proof.verified !== true || proof.positionId !== p.id || proof.source !== source ||
    proof.from !== funding.from || proof.through !== funding.through || proof.contract !== funding.contract ||
    proof.exitEvidenceDigest !== funding.exitEvidenceDigest || proof.fundingDigest !== funding.fundingDigest ||
    paperAccountHash(proof.cashFlows) !== paperAccountHash(funding.cashFlows)) throw new Error("纸面账户资金费证明不能重现");
  if (cash.length !== funding.cashFlows.length || cash.some((r, i) => {
    const f = funding.cashFlows[i];
    return Number(r.timestamp) !== f.at || r.rate_type !== f.rateType || Number(r.amount) !== f.cash || r.payload !== JSON.stringify(f);
  })) throw new Error("纸面账户资金费现金账不一致");

  const result = {remaining, realizedPnl, exitDigest, fundingCash: funding.fundingCash, fundingDigest: funding.fundingDigest};
  if (key) {
    if (closedHistories.size >= MAX_POSITIONS) closedHistories.delete(closedHistories.keys().next().value!);
    closedHistories.set(key, result);
  }
  return result;
}

/**
 * Caller owns one DB snapshot. The observation clock bounds the ledger, including every exit event.
 * A later admission clock only tightens mark/funding freshness. It cannot admit future observations.
 */
export async function valuePaperAccount(db:Pick<Client,"execute">,input:PaperAccountValuationInput,validAt=input.observedAt) {
  const {source,initialEquity,observedAt:now}=input;
  const maxFundingAge=Number(process.env.QUANT_PAPER_FUNDING_MAX_AGE_SECONDS??120)*1000;
  if(!/^(binance|okx|gate):(live|testnet)$/.test(source)||!Number.isFinite(initialEquity)||initialEquity<=0||
    !Number.isSafeInteger(now)||now<=0||!Number.isSafeInteger(validAt)||validAt<now||
    !Number.isSafeInteger(maxFundingAge/1000)||maxFundingAge<1000||maxFundingAge>120000)
    throw new Error("纸面账户身份、初始资金、时钟或资金费时效无效");
  const marks=new Map<string,MarkPriceObservation>();
  for(const mark of input.marks) {
    assertMarkPriceObservation(mark,mark.contract,source,now);
    if(validAt!==now)assertMarkPriceObservation(mark,mark.contract,source,validAt);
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
  if(rows.length>MAX_POSITIONS)throw new Error("纸面账户持仓历史超出读取上限");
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
    const events=(await db.execute({sql:"SELECT * FROM quant_paper_exit_observations WHERE position_id=? ORDER BY revision LIMIT 100001",args:[p.id]})).rows;
    observationsRead+=events.length;
    if(observationsRead>1000000)throw new Error("纸面账户事件总量超出读取上限");
    if(!events.length)throw new Error("纸面账户退出或盈亏证据不完整");
    if(events.length>MAX_EVENTS)throw new Error("退出回放超出明确读取上限");
    const saved=(await db.execute({sql:open?
      "SELECT through,payload,snapshot FROM quant_paper_funding_coverage WHERE position_id=? ORDER BY through DESC LIMIT 1":
      "SELECT source,through,payload,snapshot FROM quant_paper_funding_audits WHERE position_id=?",args:[p.id]})).rows[0];
    if(!saved)throw new Error("纸面账户缺少资金费证明");
    if(!open&&saved.source!==source)throw new Error("纸面账户资金费证明不能重现");
    const through=Number(saved.through);
    if(!Number.isSafeInteger(through)||through<opened||through>now||(open?validAt-through>maxFundingAge:through!==Number(p.closed_at)))
      throw new Error("纸面账户资金费证明过期或时间不一致");
    const cash=(await db.execute({sql:"SELECT timestamp,rate_type,amount,payload FROM quant_paper_funding_cash WHERE position_id=? ORDER BY timestamp,rate_type LIMIT 20001",args:[p.id]})).rows;
    if(cash.length>20000)throw new Error("纸面账户资金费现金账不一致");
    const history=verifyHistory(source,p,events,saved,cash,now);
    const remaining=history.remaining;
    const mark=open?marks.get(`${p.symbol}_USDT`):undefined;
    if(open&&!mark)throw new Error("纸面账户未平仓缺少独立标记价");
    const gross=open?(mark!.price-price)*(p.side==="long"?1:-1)*remaining:0;
    // Closed-leg P&L already includes its allocated entry fee. Charge only the still-open allocation here.
    const remainingEntryFee=open?price*remaining*feeBps/10000:0;
    positions.push({id:String(p.id),symbol:String(p.symbol),side:String(p.side),status:String(p.status),remaining:open?remaining:0,
      margin:open?margin:0,realizedPnl:history.realizedPnl,unrealizedGross:gross,remainingEntryFee,fundingCash:history.fundingCash,fundingThrough:through,
      ...(mark?{mark}:{}),exitDigest:history.exitDigest,fundingDigest:history.fundingDigest,entryDigest:paperAccountHash(entry)});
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
