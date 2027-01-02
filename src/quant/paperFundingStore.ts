import type { Client } from "@libsql/client";
import { auditVerifiedPaperFunding } from "./paperExitFundingAudit";
import { exitHistory, preparePaperReplay, readPaperExits } from "./paperReplay";
import { validateResearchFunding, type ResearchFunding } from "./researchFunding";

export const PAPER_FUNDING_SQL=[
  `CREATE TABLE IF NOT EXISTS quant_paper_funding_coverage (
    position_id TEXT NOT NULL, through INTEGER NOT NULL, payload TEXT NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(position_id,through))`,
  `CREATE TABLE IF NOT EXISTS quant_paper_funding_audits (
    position_id TEXT PRIMARY KEY, source TEXT NOT NULL, through INTEGER NOT NULL, payload TEXT NOT NULL, snapshot TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS quant_paper_funding_cash (
    position_id TEXT NOT NULL, timestamp INTEGER NOT NULL, rate_type TEXT NOT NULL,
    amount REAL NOT NULL CHECK(amount BETWEEN -1e308 AND 1e308), payload TEXT NOT NULL,
    PRIMARY KEY(position_id,timestamp,rate_type))`,
  "CREATE INDEX IF NOT EXISTS quant_paper_funding_cash_time ON quant_paper_funding_cash(timestamp)",
  ...["quant_paper_funding_audits","quant_paper_funding_cash","quant_paper_funding_coverage"].flatMap(table=>[
    `CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'Paper funding is immutable'); END`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'Paper funding must be retained'); END`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
      WHEN EXISTS(SELECT 1 FROM ${table} WHERE rowid=NEW.rowid OR (position_id=NEW.position_id${table.endsWith("cash")?" AND timestamp=NEW.timestamp AND rate_type=NEW.rate_type":table.endsWith("coverage")?" AND through=NEW.through":""}))
      BEGIN SELECT RAISE(ABORT,'Paper funding cannot be replaced'); END`,
  ]),
];

/** Caller captures history first. No network or model requests inside the write transaction. */
export async function recordPaperFunding(db:Client,positionId:string,value:ResearchFunding,maximumRows=20000) {
  if(!Number.isSafeInteger(maximumRows)||maximumRows<1||maximumRows>100000)throw new Error("纸面资金费读取上限无效");
  await preparePaperReplay(db,positionId,[],maximumRows);
  const tx=await db.transaction("write");
  try {
    const position=(await tx.execute({sql:"SELECT p.*,e.payload AS entry_payload FROM quant_paper_positions p LEFT JOIN quant_events e ON e.id=p.id WHERE p.id=?",args:[positionId]})).rows[0];
    if(!position)throw new Error("纸面资金费持仓不存在");
    const funding=validateResearchFunding(value,Number(position.opened_at),Number(position.closed_at));
    const {full}=await fundingHistory(tx,positionId,funding,maximumRows);
    const raw=auditVerifiedPaperFunding(position as any,full,funding,false);
    const audit={...raw,runtimeBudgetPaymentsRecorded:true,
      limitations:raw.limitations.filter(s=>s!=="funding_not_booked_by_readonly_audit").concat("funding_coverage_only_for_recorded_closed_positions")};
    const encoded=JSON.stringify(audit),snapshot=JSON.stringify(funding);
    const saved=(await tx.execute({sql:"SELECT * FROM quant_paper_funding_audits WHERE position_id=?",args:[positionId]})).rows[0];
    if(saved) {
      if(saved.payload!==encoded||saved.snapshot!==snapshot||saved.source!==audit.source||Number(saved.through)!==audit.through)
        throw new Error("纸面资金费已入账证据发生变化");
      const cash=(await tx.execute({sql:"SELECT * FROM quant_paper_funding_cash WHERE position_id=? ORDER BY timestamp,rate_type",args:[positionId]})).rows;
      if(cash.length!==audit.cashFlows.length||cash.some((r,i)=>r.payload!==JSON.stringify(audit.cashFlows[i])||Number(r.amount)!==audit.cashFlows[i].cash||Number(r.timestamp)!==audit.cashFlows[i].at||r.rate_type!==audit.cashFlows[i].rateType))
        throw new Error("纸面资金费现金流与证明不一致");
      await tx.commit();return {recorded:false,audit};
    }
    await tx.execute({sql:"INSERT INTO quant_paper_funding_audits VALUES(?,?,?,?,?)",args:[positionId,audit.source,audit.through,encoded,snapshot]});
    await writeFundingCash(tx,positionId,audit.cashFlows);
    await tx.execute({sql:"INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,0,'paper','funding_recorded','historical_funding_audit',?,?)",
      args:[`funding:${positionId}`,position.symbol,position.strategy,JSON.stringify({positionId,source:audit.source,through:audit.through,
        fundingDigest:audit.fundingDigest,exitEvidenceDigest:audit.exitEvidenceDigest,paid:audit.paid,received:audit.received,
        fundingCash:audit.fundingCash,netPnl:audit.netPnl,actualAccountAttribution:false}),new Date().toISOString()]});
    await tx.commit();return {recorded:true,audit};
  } catch(error){await tx.rollback();throw error;} finally{tx.close();}
}

type FundingTx=Awaited<ReturnType<Client["transaction"]>>;
async function fundingHistory(tx:FundingTx,id:string,funding:ResearchFunding,maximumRows:number) {
  const prior=(await tx.execute({sql:"SELECT * FROM quant_paper_funding_coverage WHERE position_id=? ORDER BY through DESC LIMIT 1",args:[id]})).rows[0];
  const cutoffs=prior ? [Number(prior.through),funding.through] : [funding.through];
  const evidence=await readPaperExits(tx,id,cutoffs,{limit:maximumRows});
  const history=evidence.history ?? exitHistory(evidence.rows,cutoffs,maximumRows);
  if(!prior)return history;
  const through=Number(prior.through),snapshot=JSON.parse(String(prior.snapshot)),audit=JSON.parse(String(prior.payload));
  const replay=history.prefixes.get(through)?.replay;
  if(funding.through<through||funding.source!==snapshot.source||funding.contract!==snapshot.contract||funding.from!==snapshot.from||
    JSON.stringify(funding.events.filter(e=>e.t<=through))!==JSON.stringify(snapshot.events)||
    !replay?.verified||replay.evidenceDigest!==audit.exitEvidenceDigest)
    throw new Error("纸面资金费已覆盖的历史输入发生变化或覆盖倒退");
  return history;
}
async function writeFundingCash(tx:FundingTx,id:string,flows:ReturnType<typeof auditVerifiedPaperFunding>["cashFlows"],allowInsert=true) {
  for(const flow of flows) {
    const encoded=JSON.stringify(flow);
    const old=(await tx.execute({sql:"SELECT * FROM quant_paper_funding_cash WHERE position_id=? AND timestamp=? AND rate_type=?",args:[id,flow.at,flow.rateType]})).rows[0];
    if(old) {
      if(old.payload!==encoded||Number(old.amount)!==flow.cash)throw new Error("纸面资金费历史现金流不能改写");
    } else {
      if(!allowInsert)throw new Error("纸面资金费已保存证明缺失现金流");
      await tx.execute({sql:"INSERT INTO quant_paper_funding_cash VALUES(?,?,?,?,?)",args:[id,flow.at,flow.rateType,flow.cash,encoded]});
    }
  }
  const count=(await tx.execute({sql:"SELECT COUNT(*) AS n FROM quant_paper_funding_cash WHERE position_id=?",args:[id]})).rows[0];
  if(Number(count.n)!==flows.length)throw new Error("纸面资金费存在证明外的现金流");
}

/** Persist an observed prefix even if exits have advanced while historical rates were loading. */
export async function recordPaperFundingCoverage(db:Client,id:string,value:ResearchFunding,maximumRows=20000) {
  if(!Number.isSafeInteger(maximumRows)||maximumRows<1||maximumRows>100000)throw new Error("纸面资金费读取上限无效");
  await preparePaperReplay(db,id,[value.through],maximumRows);
  const tx=await db.transaction("write");
  try {
    const position=(await tx.execute({sql:"SELECT p.*,e.payload AS entry_payload FROM quant_paper_positions p LEFT JOIN quant_events e ON e.id=p.id WHERE p.id=?",args:[id]})).rows[0];
    if(!position)throw new Error("纸面资金费持仓不存在");
    const funding=validateResearchFunding(value,Number(position.opened_at),value.through);
    const {full,prefixes}=await fundingHistory(tx,id,funding,maximumRows);
    if(full.replay.netPnl!==Number(position.pnl))throw new Error("纸面资金费当前账本不可重放");
    const {remaining}=full;
    if((position.status==="closed"?full.quantity:remaining)!==Number(position.quantity)||
      (position.status==="closed")!==(remaining===0)||!["open","closed"].includes(String(position.status)))throw new Error("纸面资金费当前数量不一致");
    const prefix=prefixes.get(funding.through);
    if(!prefix)throw new Error("资金费覆盖必须截止于已记录观察");
    const quantity=prefix.remaining;
    const raw=auditVerifiedPaperFunding({...position,status:quantity===0?"closed":"open",quantity:quantity||full.quantity,
      pnl:prefix.replay.netPnl,closed_at:quantity===0?funding.through:null} as any,prefix,funding,true);
    const audit={...raw,runtimeBudgetPaymentsRecorded:true,limitations:raw.limitations.filter(s=>s!=="funding_not_booked_by_readonly_audit").concat("funding_coverage_ends_at_recorded_observation")};
    const encoded=JSON.stringify(audit),snapshot=JSON.stringify(funding);
    const saved=(await tx.execute({sql:"SELECT * FROM quant_paper_funding_coverage WHERE position_id=? AND through=?",args:[id,funding.through]})).rows[0];
    if(saved&&(saved.payload!==encoded||saved.snapshot!==snapshot))throw new Error("纸面资金费覆盖证明发生变化");
    await writeFundingCash(tx,id,audit.cashFlows,!saved);
    if(!saved) {
      await tx.execute({sql:"INSERT INTO quant_paper_funding_coverage VALUES(?,?,?,?)",args:[id,funding.through,encoded,snapshot]});
      await tx.execute({sql:"INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,0,'paper','funding_recorded','observed_funding_prefix',?,?)",
        args:[`funding-prefix:${id}:${funding.through}`,position.symbol,position.strategy,JSON.stringify({positionId:id,through:funding.through,source:audit.source,
          fundingDigest:audit.fundingDigest,exitEvidenceDigest:audit.exitEvidenceDigest,paid:audit.paid,received:audit.received}),new Date().toISOString()]});
    }
    await tx.commit();return {recorded:!saved,audit};
  }catch(error){await tx.rollback();throw error;}finally{tx.close();}
}
