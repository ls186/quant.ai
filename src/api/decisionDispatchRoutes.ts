import {getRuntimeString} from "../utils/runtimeConfig";
import {Hono,type Context} from 'hono';
import type {Client} from '@libsql/client';
import {dispatchJobs,dispatchCoverage,loadDispatchConfig,saveDispatchConfig} from '../services/decisionDispatch';
import {quantEnvironment} from '../quant/environment';
import {configuration,saveConfiguration,history} from '../portfolio/store';
import {portfolioPolicy} from '../portfolio/policy';
import {executionAvailable,requiredPortfolioExecutionPhrase} from '../portfolio/reservation';
import {admissionStats} from "../portfolio/admissionStats";
import {portfolioMonitor} from '../portfolio/monitor';
export function createDecisionDispatchRoutes(authorize:(c:Context)=>Response|undefined,db:Client, readMonitor = portfolioMonitor, reader = db){
  const app=new Hono();app.use('*',async(c,next)=>{const denied=authorize(c);if(denied)return denied;await next();});
  async function switches(){
    const {signalPipelineEnabled}=await import("../scanner/portfolioBridge");
    return {pipelineOn:await signalPipelineEnabled(),makerOn:(await getRuntimeString("LLM_RESTING_LIMIT_ORDER_ENABLED",
      process.env.LLM_RESTING_LIMIT_ORDER_ENABLED || "false")).trim().toLowerCase()==="true"};
  }
  app.get('/portfolio/monitor',async c=>{
    c.header('Cache-Control','no-store');
    try { return c.json({success:true,...await readMonitor(reader)}); }
    catch { return c.json({success:false,code:'portfolio_monitor_unavailable'},503); }
  });
  app.get('/portfolio/abstention',async c=>{
    c.header('Cache-Control','no-store');
    try {
      const {assessment}=await import('../portfolio/abstention');
      const {createExchangeClient}=await import('../services/exchangeClient');
      return c.json({success:true,...await assessment(reader,quantEnvironment().id,createExchangeClient())});
    } catch {return c.json({success:false,code:'assessment_unavailable'},503);}
  });
  app.get('/portfolio/counterfactual-cases',async c=>{
    c.header('Cache-Control','no-store');
    try {
      const {initPortfolio}=await import('../portfolio/store');
      const {summarizeCounterfactualCases}=await import('../portfolio/counterfactualCases');
      await initPortfolio(reader);
      const limit=Number(c.req.query('limit')||20);
      return c.json({success:true,...await summarizeCounterfactualCases(reader,quantEnvironment().id,Number.isFinite(limit)?limit:20)});
    } catch {return c.json({success:false,code:'counterfactual_cases_unavailable'},503);}
  });
  app.get('/portfolio/adaptation',async c=>{
    c.header('Cache-Control','no-store');
    try {
      const {initPortfolio}=await import('../portfolio/store');
      const {summarizePortfolioAdaptation}=await import('../portfolio/adaptation');
      await initPortfolio(reader);
      return c.json({success:true,...await summarizePortfolioAdaptation(reader,quantEnvironment().id)});
    } catch {return c.json({success:false,code:'portfolio_adaptation_unavailable'},503);}
  });
  app.put('/portfolio/adaptation/config',async c=>{
    try {
      const body=await c.req.json();
      if(typeof body?.autoPromote!=='boolean') return c.json({success:false,code:'invalid_adaptation_config'},400);
      const {initPortfolio}=await import('../portfolio/store');
      const {setAdaptationAutoPromote,summarizePortfolioAdaptation}=await import('../portfolio/adaptation');
      await initPortfolio(db);
      const envId=quantEnvironment().id;
      await setAdaptationAutoPromote(db,envId,body.autoPromote);
      return c.json({success:true,...await summarizePortfolioAdaptation(db,envId)});
    } catch {return c.json({success:false,code:'portfolio_adaptation_update_failed'},500);}
  });
  app.post('/portfolio/adaptation/rollback',async c=>{
    try {
      const {initPortfolio}=await import('../portfolio/store');
      const {manualRollbackAdaptation,summarizePortfolioAdaptation}=await import('../portfolio/adaptation');
      await initPortfolio(db);
      const envId=quantEnvironment().id;
      const res=await manualRollbackAdaptation(db,envId);
      return c.json({success:res.success,message:res.message,...await summarizePortfolioAdaptation(db,envId)},res.success?200:400);
    } catch {return c.json({success:false,code:'portfolio_adaptation_rollback_failed'},500);}
  });
  app.get('/portfolio',async c=>{
    try{
      c.header('Cache-Control','no-store');
      const config=await configuration(reader);
      const id=c.req.query('cycleId');
      if(id!==undefined&&!/^[a-f0-9]{64}$/.test(id))return c.json({success:false,code:'invalid_cycle_id'},400);
      const env=quantEnvironment();
      const cycles=await history(reader,env.id,20,id);
      const admission=id ? undefined : await admissionStats(reader,env.id).catch(()=>null);
      return c.json({success:true,...config,cycles,admission,...await switches(),executionAvailable:executionAvailable()&&(await loadDispatchConfig(reader)).enabled,executionNetwork:env.network,executionPhrase:requiredPortfolioExecutionPhrase()});
    }catch{return c.json({success:false,code:"portfolio_read_error"},500);}
  });
  app.put('/portfolio',async c=>{
    try{
      const {epoch,policy,confirmation}=await c.req.json();
      const next=portfolioPolicy.parse(policy);
      const current=await configuration(db);
      next.trigger ??= current.policy.trigger ?? "periodic";
      next.resting ??= current.policy.resting ?? false;
      next.controlledA ??= current.policy.controlledA ?? false;
      next.waitRecheck ??= current.policy.waitRecheck ?? false;
      next.counterfactualRecall ??= current.policy.counterfactualRecall ?? false;
      const dispatchEnabled=(await loadDispatchConfig(db)).enabled;
      if(next.mode!=="legacy" && next.trigger && next.trigger!=="periodic" && !dispatchEnabled)
        return c.json({success:false,code:"portfolio_dispatch_required"},400);
      const { signalPipelineEnabled } = await import('../scanner/portfolioBridge');
      const pipelineOn = await signalPipelineEnabled();
      if(next.mode!=="legacy" && next.trigger==="event" && !pipelineOn)
        return c.json({success:false,code:"portfolio_pipeline_required"},400);
      if(typeof epoch!=="string"||next.mode==="execute"&&(!executionAvailable()||
         !dispatchEnabled||confirmation!==requiredPortfolioExecutionPhrase()))
         return c.json({success:false,code:"portfolio_unavailable"},400);
      const saved=await saveConfiguration(db,next,epoch);
      const warnings: string[] = [];
      if(next.mode!=="legacy" && next.trigger==="hybrid" && !pipelineOn) warnings.push("portfolio_pipeline_disabled");
      const opMode = (await db.execute("SELECT value FROM system_config WHERE key='operation_mode'")).rows[0]?.value;
      if(next.mode!=="legacy" && opMode!=="trading_loop") warnings.push("operation_mode_not_trading_loop");
      return c.json({success:true,...saved,warnings,...await switches()});
    }catch(e){
      if(e instanceof Error&&e.message==="portfolio_version_conflict")return c.json({success:false,code:e.message},409);
      return c.json({success:false,code:"portfolio_invalid_config"},400);
    }
  });
  app.get('/',async c=>{try{const config=await loadDispatchConfig(reader);return c.json({success:true,config,
    jobs:(await dispatchJobs(reader)).slice(0,100),positions:await dispatchCoverage(reader,config,quantEnvironment().id)});
  }catch(e){return c.json({success:false,message:String(e)},500);}});
  app.put('/',async c=>{try{
    const body=await c.req.json();
    if(body && body.enabled===false){
      const current=await configuration(db);
      if(current.policy.mode==="execute"||(current.policy.mode!=="legacy"&&["event","hybrid"].includes(current.policy.trigger??""))){
        return c.json({success:false,code:"portfolio_requires_dispatch",message:"当前组合模式依赖统一调度，请先切换为组合影子（仅周期）或原有 AI 策略后再关闭统一调度"},400);
      }
    }
    return c.json({success:true,config:await saveDispatchConfig(db,body)});
  }catch(e){return c.json({success:false,message:String(e)},400);}});return app;
}
