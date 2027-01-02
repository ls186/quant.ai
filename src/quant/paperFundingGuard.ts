import type { Client } from "@libsql/client";
import { createHash } from "node:crypto";
import { validateResearchFunding } from "./researchFunding";

type Reader=Pick<Client,"execute">;
const hash=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const ageError="paper_funding_config: 资金费覆盖时效必须为 1 至 120 秒";
export function paperFundingMaxAgeMs(message=ageError) {
  const seconds=Number(process.env.QUANT_PAPER_FUNDING_MAX_AGE_SECONDS??120);
  if(!Number.isSafeInteger(seconds)||seconds<1||seconds>120)throw new Error(message);
  return seconds*1000;
}
/** Must run in a caller-owned snapshot/transaction when used as a commit fence. */
export async function assertPaperFundingCoverage(db:Reader,source:string,now=Date.now()) {
  const seconds=paperFundingMaxAgeMs()/1000;
  if(!Number.isSafeInteger(now)||now<=0)throw new Error(ageError);
  const start=Math.floor((now+28800000)/86400000)*86400000-28800000;
  const rows=(await db.execute({sql:`SELECT p.*,e.payload AS entry_payload,s.observed_at,
    CASE WHEN p.status='closed' THEN a.through ELSE f.through END AS funding_through,
    CASE WHEN p.status='closed' THEN a.payload ELSE f.payload END AS funding_payload,
    CASE WHEN p.status='closed' THEN a.snapshot ELSE f.snapshot END AS funding_snapshot
    FROM quant_paper_positions p LEFT JOIN quant_events e ON e.id=p.id
    LEFT JOIN quant_paper_exit_state s ON s.position_id=p.id
    LEFT JOIN quant_paper_funding_audits a ON a.position_id=p.id
    LEFT JOIN quant_paper_funding_coverage f ON f.position_id=p.id AND f.through=(SELECT MAX(through) FROM quant_paper_funding_coverage WHERE position_id=p.id)
    WHERE p.status='open' OR p.closed_at>=? ORDER BY p.id LIMIT 10001`,args:[start]})).rows;
  if(rows.length>10000)throw new Error("paper_funding_capacity: 资金费核验超出读取上限");
  const evidence:unknown[]=[];
  for(const row of rows) {
    if(!row.funding_payload||!row.funding_snapshot)throw new Error(`paper_funding_missing: ${row.id} 缺少资金费覆盖证明`);
    const proof=JSON.parse(String(row.funding_payload)),entry=JSON.parse(String(row.entry_payload));
    const through=Number(row.funding_through),opened=Number(row.opened_at);
    const originalSource=entry.simulation?.source;
    if(!Number.isSafeInteger(through)||through<opened||through>now||opened>now||
      (row.status==='open'?(now-through>seconds*1000||through>Number(row.observed_at)):through!==Number(row.closed_at)))
      throw new Error(`paper_funding_stale: ${row.id} 资金费覆盖过期或时间不一致`);
    if(!["open","closed"].includes(String(row.status))||proof.verified!==true||proof.runtimeBudgetPaymentsRecorded!==true||proof.positionId!==row.id||proof.through!==through||
      proof.from!==opened||proof.source!==originalSource||(row.status==="open"&&originalSource!==source)||proof.contract!==`${row.symbol}_USDT`)
      throw new Error(`paper_funding_identity: ${row.id} 资金费来源或持仓身份不一致`);
    const snapshot=validateResearchFunding(JSON.parse(String(row.funding_snapshot)),opened,through);
    if(snapshot.source!==originalSource||snapshot.contract!==proof.contract||hash(snapshot)!==proof.fundingDigest||!Array.isArray(proof.cashFlows))
      throw new Error(`paper_funding_snapshot: ${row.id} 资金费历史证明不一致`);
    const cash=(await db.execute({sql:"SELECT timestamp,rate_type,amount,payload FROM quant_paper_funding_cash WHERE position_id=? ORDER BY timestamp,rate_type LIMIT 20001",args:[row.id]})).rows;
    if(cash.length>20000||cash.length!==proof.cashFlows.length||cash.some((r,i)=>{
      const f=proof.cashFlows[i];return !f||Number(r.timestamp)!==f.at||r.rate_type!==f.rateType||Number(r.amount)!==f.cash||!Number.isFinite(f.cash)||r.payload!==JSON.stringify(f);
    }))throw new Error(`paper_funding_cash: ${row.id} 资金费现金流不完整`);
    evidence.push([row.id,row.status,row.symbol,row.side,row.entry,row.quantity,row.margin,row.pnl,row.opened_at,row.closed_at,
      hash(JSON.parse(String(row.entry_payload))),hash(proof),hash(cash)]);
  }
  return {protocol:1,checkedAt:now,maxAgeMs:seconds*1000,positionsChecked:rows.length,source,
    digest:hash([source,start,seconds,evidence])};
}

export async function capturePaperFundingCoverage(db:Client,source:string) {
  const tx=await db.transaction("read");
  try{const proof=await assertPaperFundingCoverage(tx,source);await tx.commit();return proof;}
  catch(error){await tx.rollback();throw error;}finally{tx.close();}
}
