import type { Client } from "@libsql/client";
import { refreshPaperAccount,readPaperAccountConfig } from "./paperAccountMonitor";
import { readPaperAccountHalt,type PaperAccountRecord } from "./paperAccountStore";
import { valuePaperAccount,paperAccountHash } from "./paperAccountValuation";
import { evaluateAccountSafetySnapshot } from "./accountSafetyMath";
import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import { assertMarkPriceObservation,type MarkPriceObservation } from "../services/markPriceObservation";
import { quantSimulationSource } from "./simulationExecution";

export type PaperAccountOrder={symbol:string;side:"long"|"short";entry:number;quantity:number;margin:number;feeBps:number};
type AdmissionTiming = {refreshedAt:number; markReadyAt:number; txRequestedAt?:number; txAcquiredAt?:number};
type ClockEvidence = {
  checkedAt:number; validUntil:number; observedAt?:number; timing?:AdmissionTiming;
  limiter?:"valuation"|"mark_request"|"mark_exchange"|"funding";
};
export type PaperAccountAdmission={protocol:1;source:string;accountDigest:string;mark:MarkPriceObservation;order:PaperAccountOrder;
  timing?:AdmissionTiming};

function elapsed(end?:number,start?:number) {
  return end != null && start != null && Number.isSafeInteger(end) && Number.isSafeInteger(start) && end>=start ? end-start : null;
}

// Only fixed, numeric timing evidence is written to the error event. Never include account/mark payloads.
export class PaperAccountStaleError extends Error {
  readonly details;
  constructor(stage:"valuation"|"revalidation"|"commit", clock:ClockEvidence, now:number) {
    super(stage==="valuation" ? "paper_account_stale: 账户估值过期或时钟无效" : "paper_account_stale: 账户证据在最终写入前过期");
    const {observedAt,validUntil,checkedAt,timing}=clock;
    const expiredByMs=elapsed(now,validUntil);
    this.details={
      stage, limiter:clock.limiter ?? "evidence",
      cause:expiredByMs && elapsed(now,checkedAt)!==null ? "expired" : "clock",
      observedAt:observedAt ?? null, checkedAt, validUntil, failedAt:now,
      ageMs:elapsed(now,observedAt), expiredByMs, afterCheckMs:elapsed(now,checkedAt),
      observationReadyMs:elapsed(timing?.refreshedAt,observedAt),
      markReadMs:elapsed(timing?.markReadyAt,timing?.refreshedAt),
      preTransactionMs:elapsed(timing?.txRequestedAt,timing?.markReadyAt),
      transactionWaitMs:elapsed(timing?.txAcquiredAt,timing?.txRequestedAt),
      transactionChecksMs:elapsed(checkedAt,timing?.txAcquiredAt),
    };
  }
}
const environmentDigest=()=>paperAccountHash(["QUANT_PAPER_INITIAL_EQUITY","INITIAL_BALANCE","ACCOUNT_STOP_LOSS_USDT",
  "ACCOUNT_MAX_LOSS_USDT","ACCOUNT_TAKE_PROFIT_USDT","ACCOUNT_DRAWDOWN_FORCE_CLOSE_PERCENT","QUANT_PAPER_FUNDING_MAX_AGE_SECONDS"].map(key=>[key,process.env[key]??null]));
/** Synchronous final fence after all other awaited checks, immediately before INSERT. */
export function assertPaperAccountCommitClock(evidence:ClockEvidence & {source:string;environmentDigest:string},
  now=Date.now(),stage:"commit"|"revalidation"="commit") {
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(evidence.checkedAt)||!Number.isSafeInteger(evidence.validUntil)||
    now<evidence.checkedAt||now>evidence.validUntil)throw new PaperAccountStaleError(stage,evidence,now);
  if(evidence.source!==quantSimulationSource()||evidence.environmentDigest!==environmentDigest())
    throw new Error("paper_account_config_changed: 最终写入前账户环境变化");
}

/** Market I/O stays outside the final order transaction. No missing-observation bypass. */
export async function capturePaperAccountAdmission(db:Client,source:string,order:PaperAccountOrder,
  loadMark:(contract:string)=>Promise<MarkPriceObservation>=contract=>scannerMarketDataCache.getMarkPrice(contract)) {
  if(source!==quantSimulationSource())throw new Error("paper_account_source: 行情来源变化");
  const account=await refreshPaperAccount(db,loadMark);
  const refreshedAt=Date.now();
  if(account.source!==source||account.halt)throw new Error("paper_account_halted: 纸面账户来源变化或已熔断");
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    const mark=await Promise.race([loadMark(`${order.symbol}_USDT`),new Promise<never>((_,reject)=>{
      timer=setTimeout(()=>reject(new Error("paper_account_mark_timeout: 开仓标记价读取超时")),2000);
    })]);
    assertMarkPriceObservation(mark,`${order.symbol}_USDT`,source,Date.now());
    if(source!==quantSimulationSource())throw new Error("paper_account_source: 行情来源变化");
    return {protocol:1 as const,source,accountDigest:account.digest,mark,order:{...order},
      timing:{refreshedAt,markReadyAt:Date.now()} as AdmissionTiming};
  }finally{clearTimeout(timer);}
}

/** Caller must own the final write transaction. Re-audit all ledgers and proposed account costs. */
export async function assertPaperAccountAdmission(db:Pick<Client,"execute">,proof:PaperAccountAdmission,now=Date.now()) {
  const environment=environmentDigest();
  if(proof.protocol!==1||proof.source!==quantSimulationSource())throw new Error("paper_account_source: 行情来源变化");
  if(await readPaperAccountHalt(db,proof.source))throw new Error("paper_account_halted: 纸面账户已熔断，禁止新仓");
  const row=(await db.execute({sql:"SELECT payload FROM quant_paper_account_observations WHERE source=? ORDER BY revision DESC LIMIT 1",args:[proof.source]})).rows[0];
  if(!row)throw new Error("paper_account_missing: 缺少账户估值");
  const account=JSON.parse(String(row.payload)) as PaperAccountRecord;
  if(account.digest!==proof.accountDigest)throw new Error("paper_account_changed: 账户观察已变化");
  if(!Number.isSafeInteger(now)||!Number.isSafeInteger(account.observedAt)||now<account.observedAt||now-account.observedAt>5000)
    throw new PaperAccountStaleError("valuation",{observedAt:account.observedAt,checkedAt:now,
      validUntil:account.observedAt+5000,limiter:"valuation",timing:proof.timing},now);
  const config=await readPaperAccountConfig(db);
  if(config.initialEquity!==account.initialEquity||paperAccountHash(config.policy)!==paperAccountHash(account.policy))
    throw new Error("paper_account_config_changed: 账户配置在观察后变化");
  const marks=[...new Map(account.valuation.positions.filter(p=>p.status==="open").map(p=>[p.mark.contract,p.mark as MarkPriceObservation])).values()];
  const input={source:proof.source,initialEquity:account.initialEquity,marks,observedAt:account.observedAt};
  // Re-read the ledger in this write transaction once. Both clocks must accept the same evidence.
  // With the marks fixed, only the timestamp changes in the verified valuation at the later clock.
  const {digest,...current}=await valuePaperAccount(db,input,now,"admission");
  if(digest!==account.valuation.digest)throw new Error("paper_account_ledger_changed: 持仓、费用或资金费在观察后变化");
  const valuationDigest=paperAccountHash({...current,observedAt:now});
  const order=proof.order;
  if(!order.symbol||!["long","short"].includes(order.side)||![order.entry,order.quantity,order.margin].every(n=>Number.isFinite(n)&&n>0)||
    !Number.isFinite(order.feeBps)||order.feeBps<0)throw new Error("paper_account_order: 拟开仓数量、保证金或费用无效");
  assertMarkPriceObservation(proof.mark,`${order.symbol}_USDT`,proof.source,now);
  const openingFee=order.entry*order.quantity*order.feeBps/10000;
  const newUnrealized=(proof.mark.price-order.entry)*order.quantity*(order.side==="long"?1:-1);
  const balanceAfter=current.balance-openingFee,equityAfter=current.currentEquity-openingFee+newUnrealized;
  const existingMargin=current.positions.reduce((sum,p)=>sum+p.margin,0),marginAfter=existingMargin+order.margin;
  const availableAfter=Math.min(balanceAfter,equityAfter)-marginAfter;
  if(![openingFee,newUnrealized,balanceAfter,equityAfter,existingMargin,marginAfter,availableAfter].every(Number.isFinite)||availableAfter<0)
    throw new Error("paper_account_margin: 拟成交后账户保证金不足");
  const decision=evaluateAccountSafetySnapshot({protocol:1,currentEquity:equityAfter,initialEquity:account.initialEquity,peakEquity:account.peakEquity,policy:config.policy});
  if(decision.selected)throw new Error(`paper_account_prospective_halt: 拟成交后触发 ${decision.selected}`);
  const quotes=[...marks,proof.mark];
  const limits={
    valuation:account.observedAt+5000,
    mark_request:Math.min(...quotes.map(m=>m.requestedAt+5000)),
    mark_exchange:Math.min(...quotes.flatMap(m=>m.exchangeTime===null?[]:[m.exchangeTime+5000])),
    funding:Math.min(...current.positions.filter(p=>p.status==="open").map(p=>p.fundingThrough+current.fundingMaxAgeMs)),
  };
  const validUntil=Math.min(...Object.values(limits));
  const limiter=(Object.keys(limits) as (keyof typeof limits)[]).find(k=>limits[k]===validUntil);
  const result={protocol:1,source:proof.source,checkedAt:now,validUntil,environmentDigest:environment,accountDigest:account.digest,valuationDigest,
    observedAt:account.observedAt,limiter,timing:proof.timing,
    mark:proof.mark,order,openingFee,newUnrealized,balanceAfter,equityAfter,existingMargin,marginAfter,availableAfter,decision,
    limitations:["no_exchange_margin_tiers_or_maintenance_margin_model","no_future_close_fee_reserved"]};
  assertPaperAccountCommitClock(result,Date.now(),"revalidation");
  return result;
}
