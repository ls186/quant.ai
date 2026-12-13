import {Hono,type Context} from 'hono';
import type {Client} from '@libsql/client';
import {dispatchJobs,dispatchCoverage,loadDispatchConfig,saveDispatchConfig} from '../services/decisionDispatch';
import {quantEnvironment} from '../quant/environment';
export function createDecisionDispatchRoutes(authorize:(c:Context)=>Response|undefined,db:Client){
  const app=new Hono();app.use('*',async(c,next)=>{const denied=authorize(c);if(denied)return denied;await next();});
  app.get('/',async c=>{try{const config=await loadDispatchConfig(db);return c.json({success:true,config,
    jobs:(await dispatchJobs(db)).slice(0,100),positions:await dispatchCoverage(db,config,quantEnvironment().id)});
  }catch(e){return c.json({success:false,message:String(e)},500);}});
  app.put('/',async c=>{try{return c.json({success:true,config:await saveDispatchConfig(db,await c.req.json())});}
    catch(e){return c.json({success:false,message:String(e)},400);}});return app;
}
