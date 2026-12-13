import {Hono,type Context} from 'hono';
import type {Client} from '@libsql/client';
import {dispatchJobs,dispatchCoverage,loadDispatchConfig,saveDispatchConfig} from '../services/decisionDispatch';
import {quantEnvironment} from '../quant/environment';
import {configuration,saveConfiguration,history} from '../portfolio/store';
import {portfolioPolicy} from '../portfolio/policy';
import {executionAvailable} from '../portfolio/reservation';
import {portfolioMonitor} from '../portfolio/monitor';
export function createDecisionDispatchRoutes(authorize:(c:Context)=>Response|undefined,db:Client, readMonitor = portfolioMonitor, reader = db){
  const app=new Hono();app.use('*',async(c,next)=>{const denied=authorize(c);if(denied)return denied;await next();});
  app.get('/portfolio/monitor',async c=>{
    c.header('Cache-Control','no-store');
    try { return c.json({success:true,...await readMonitor(reader)}); }
    catch { return c.json({success:false,code:'portfolio_monitor_unavailable'},503); }
  });
  app.get('/portfolio',async c=>{
    try{
      c.header('Cache-Control','no-store');
      const config=await configuration(reader);
      const id=c.req.query('cycleId');
      if(id!==undefined&&!/^[a-f0-9]{64}$/.test(id))return c.json({success:false,code:'invalid_cycle_id'},400);
      const cycles=await history(reader,quantEnvironment().id,20,id);
      return c.json({success:true,...config,cycles,executionAvailable:executionAvailable()&&(await loadDispatchConfig(reader)).enabled});
    }catch{return c.json({success:false,code:"portfolio_read_error"},500);}
  });
  app.put('/portfolio',async c=>{
    try{
      const {epoch,policy,confirmation}=await c.req.json();
      const next=portfolioPolicy.parse(policy);
      if(next.mode!=="legacy" && next.trigger && next.trigger!=="periodic" && !(await loadDispatchConfig(db)).enabled)
        return c.json({success:false,code:"portfolio_dispatch_required"},400);
      if(typeof epoch!=="string"||next.mode==="execute"&&(!executionAvailable()||
         !(await loadDispatchConfig(db)).enabled||confirmation!=="确认启用组合测试网执行"))
         return c.json({success:false,code:"portfolio_unavailable"},400);
      const saved=await saveConfiguration(db,next,epoch);
      return c.json({success:true,...saved});
    }catch(e){
      if(e instanceof Error&&e.message==="portfolio_version_conflict")return c.json({success:false,code:e.message},409);
      return c.json({success:false,code:"portfolio_invalid_config"},400);
    }
  });
  app.get('/',async c=>{try{const config=await loadDispatchConfig(reader);return c.json({success:true,config,
    jobs:(await dispatchJobs(reader)).slice(0,100),positions:await dispatchCoverage(reader,config,quantEnvironment().id)});
  }catch(e){return c.json({success:false,message:String(e)},500);}});
  app.put('/',async c=>{try{return c.json({success:true,config:await saveDispatchConfig(db,await c.req.json())});}
    catch(e){return c.json({success:false,message:String(e)},400);}});return app;
}
