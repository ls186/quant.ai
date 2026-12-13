import type {Client} from '@libsql/client';
import type {QuantSignal,QuantConfig} from './strategies';

/** Only an explicit preflight rejection proves this claim never entered execution. */
function preflightRejected(row:Record<string,unknown>) {
  if(row.status!=='blocked')return false;
  try {
    const payload=JSON.parse(String(row.payload)),ranking=payload.portfolio?.ranking,assessment=ranking?.executionAssessment;
    return ranking?.candidateMode==='enforce'&&assessment?.version===1&&assessment.allowed===false&&
      typeof assessment.reasonCode==='string'&&payload.result?.reasonCode===assessment.reasonCode;
  }catch{return false;}
}

/** Serialize claim creation and same-symbol/bar reservation without holding locks during exchange I/O. */
export async function claimRankedCandidate(db:Client,input:{id:string;signal:QuantSignal;execution:QuantConfig['execution'];ranking:unknown}) {
  const {id,signal,execution,ranking}=input;
  const tx=await db.transaction('write');
  try {
    const inserted=await tx.execute({sql:"INSERT OR IGNORE INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,?,?,'pending','等待组合预算复核',?,?)",
      args:[id,signal.symbol,signal.strategy,signal.barClose,execution,JSON.stringify({signal,portfolio:{ranking}}),new Date().toISOString()]});
    if(!inserted.rowsAffected){await tx.commit();return {claimed:false,reservedBy:null};}
    const prefix=`signal:${signal.symbol}:`;
    const existing=await tx.execute({sql:"SELECT id,status,payload FROM quant_events WHERE id>=? AND id<? AND id<>? AND symbol=? AND bar_close=? AND execution=? ORDER BY id",
      args:[prefix,prefix+'\uffff',id,signal.symbol,signal.barClose,execution]});
    const reserved=existing.rows.find(row=>!preflightRejected(row));
    await tx.commit();
    return {claimed:true,reservedBy:reserved?String(reserved.id):null};
  }catch(error){await tx.rollback();throw error;}finally{tx.close();}
}
