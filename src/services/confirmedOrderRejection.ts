import type {Client} from '@libsql/client';

export class ConfirmedOrderRejectedError extends Error {
  constructor(readonly receipt:{version:1;exchange:'okx';request:Record<string,unknown>;response:unknown;observedAt:number}) {
    super('OKX explicitly rejected the opening order: price outside exchange limits (51006)');
    this.name='ConfirmedOrderRejectedError';
  }
}

/** Only a complete, identity-matched single opening-order rejection qualifies. A lookup miss never does. */
export function confirmedOkxPriceRejection(httpStatus:number,method:string,path:string,body:Record<string,unknown>|undefined,data:any) {
  const row=data?.data?.[0];
  if(httpStatus!==200||method!=='POST'||path!=='/api/v5/trade/order'||data?.code!=='1'||
    !Array.isArray(data.data)||data.data.length!==1||row?.sCode!=='51006'||row.ordId!==''||
    !body||typeof body.clOrdId!=='string'||!/^[a-zA-Z0-9]{1,32}$/.test(body.clOrdId)||row.clOrdId!==body.clOrdId||
    typeof body.instId!=='string'||!body.instId.endsWith('-USDT-SWAP')||body.reduceOnly!==undefined||
    !((body.side==='buy'&&body.posSide==='long')||(body.side==='sell'&&body.posSide==='short'))||
    !['limit','ioc','fok','post_only'].includes(String(body.ordType))||!Number.isFinite(Number(body.sz))||Number(body.sz)<=0||
    !Number.isFinite(Number(body.px))||Number(body.px)<=0)return undefined;
  return new ConfirmedOrderRejectedError({version:1,exchange:'okx',request:structuredClone(body),response:structuredClone(data),observedAt:Date.now()});
}

/** Persist before clearing uncertainty. Audit failure must leave the caller in reconciliation. */
export async function saveConfirmedOrderRejection(db:Pick<Client,'execute'>,error:ConfirmedOrderRejectedError,clientOrderId:string|undefined,contract:string) {
  const proof=error.receipt;
  if(!clientOrderId||proof.request.clOrdId!==clientOrderId||proof.request.instId!==contract.replace('_USDT','-USDT-SWAP')||
    !confirmedOkxPriceRejection(200,'POST','/api/v5/trade/order',proof.request,proof.response))throw new Error('拒单回执与本次委托身份不匹配');
  const key=`audit:confirmed_order_rejection:${clientOrderId}`,value=JSON.stringify(proof);
  await db.execute({sql:'INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING',args:[key,value,new Date(proof.observedAt).toISOString()]});
  const row=(await db.execute({sql:'SELECT value FROM system_config WHERE key=?',args:[key]})).rows[0];
  if(row?.value!==value)throw new Error('拒单审计内容冲突或写入失败');
}
