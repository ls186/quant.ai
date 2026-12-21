import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import type { MiddlewareHandler } from "hono";
import { quantEnvironment } from "../quant/environment";

export const manualTradePath = /^\/api\/(?:open-position(?:\/limit)?|close-position|positions\/[^/]+\/(?:add|reduce)|tokenized-stock-contracts\/(?:open|resting-orders|positions\/[^/]+\/(?:add|close|reduce)))$/;
const hash = (s:string) => createHash("sha256").update(s).digest("hex");
const pending = {success:false,accepted:true,state:"reconciling",message:"成交待核验，请勿重复提交"};

const active=new AsyncLocalStorage<{db:Client;id:string;env:string;link?:Record<string,string>}>();
export function dashboardDispatch(){return !!active.getStore();}
export async function linkManualReceipt(intentId:string,fields:Record<string,string>={}){
  const request=active.getStore();
  if(!request || request.link)return;
  if(request.env!==quantEnvironment().id)throw Error("账户已切换，请重新核验");
  const link={intentId,...fields};
  const saved=await request.db.execute({sql:"UPDATE dashboard_trade_receipts SET response=?,http=202 WHERE id=? AND response IS NULL",
    args:[JSON.stringify({...pending,...link,receiptEnvironment:request.env}),request.id]});
  if(!saved.rowsAffected)throw Error("请求已受理");
  request.link=link;
}

// Claim before dispatch, including across workers. An interrupted request is never retried here.
export function manualReceipts(db:Client): MiddlewareHandler {
  return async (c,next) => {
    const path=c.req.path;
    if(c.req.method!=="POST" || !manualTradePath.test(path)) return next();
    const body=await c.req.json().catch(()=>({}));
    const key=c.req.header("Idempotency-Key") || body?.idempotencyKey;
    if(!key) return next(); // legacy clients without a request identity
    if(typeof key!=="string" || key.length>200) return c.json({success:false,message:"无效请求标识"},400);
    const env=quantEnvironment().id;
    const id=hash(JSON.stringify([env,path,key]));
    const fingerprint=hash(JSON.stringify(body));
    await db.execute(`CREATE TABLE IF NOT EXISTS dashboard_trade_receipts(
      id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT, http INTEGER, created INTEGER NOT NULL)`);
    const claim=await db.execute({sql:"INSERT OR IGNORE INTO dashboard_trade_receipts(id,fingerprint,created) VALUES(?,?,?)",args:[id,fingerprint,Date.now()]});
    if(!claim.rowsAffected){
      const r=(await db.execute({sql:"SELECT * FROM dashboard_trade_receipts WHERE id=?",args:[id]})).rows[0];
      if(r?.fingerprint!==fingerprint) return c.json({success:false,message:"请求标识已用于不同参数"},409);
      if(!r.response) return c.json(pending,202);
      return new Response(String(r.response),{status:Number(r.http),headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
    }
    const ctx={db,id,env,link:undefined as Record<string,string>|undefined};
    await active.run(ctx,next);
    const data=await c.res.clone().json().catch(()=>null) as any;
    if(!data || (c.res.status>=500 && !data.state && !data.result?.state)) {
      if (ctx.link) {
        c.res=c.json({...pending,...ctx.link,receiptEnvironment:env},202);
        return;
      }
      await db.execute({sql:"DELETE FROM dashboard_trade_receipts WHERE id=? AND response IS NULL",args:[id]}).catch(()=>{});
      return;
    }
    const inner=data.result || data.data || data;
    if(inner.state==="reconciling" || inner.reasonCode==="receipt_pending" || data.state==="reconciling"){
      Object.assign(data,pending,ctx.link,{receiptEnvironment:env});
      c.res=c.json(data,202);
    } else if (c.res.status===202 && !ctx.link && (inner.state==="queued" || inner.state==="closing" || data.state==="queued" || data.state==="closing")) {
      await db.execute({sql:"DELETE FROM dashboard_trade_receipts WHERE id=? AND response IS NULL",args:[id]}).catch(()=>{});
      return;
    }
    await db.execute({sql:"UPDATE dashboard_trade_receipts SET response=?,http=? WHERE id=? AND (http IS NULL OR http=202)",args:[JSON.stringify(data),c.res.status,id]});
  };
}
