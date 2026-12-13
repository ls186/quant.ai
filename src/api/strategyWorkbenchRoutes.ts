import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { createStrategyWorkbench } from '../services/strategyWorkbench';
export function createStrategyWorkbenchRoutes(authorize: (c: Context)=>Response|undefined, service: ReturnType<typeof createStrategyWorkbench>) {
  const app = new Hono();
  let busy = false;
  app.use('*',async(c,next)=>{c.header('Cache-Control','no-store');const denied=authorize(c);if(denied)return denied;await next();});
  app.use('*',bodyLimit({maxSize:8192,onError:c=>c.json({success:false,message:'请求过大'},413)}));
  app.get('/',async c=>{try{return c.json({success:true,...await service.current(),drafts:await service.list()});}
    catch{return c.json({success:false,message:'工作台读取失败，请刷新重试'},503);}});
  app.post('/drafts',async c=>{try{return c.json({success:true,...await service.create(await c.req.json())});}
    catch(error){if(error instanceof Error&&error.name==='BodyLimitError')throw error;return c.json({success:false,message:error instanceof Error?error.message:'草稿保存失败'},400);}});
  app.post('/drafts/:id/:action',async c=>{
    if(busy)return c.json({success:false,message:'工作台任务正在执行，请稍后重试'},429);
    busy=true;
    try {
      const body=await c.req.json();
      if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>k!=='confirmation'))throw new Error('操作参数无效');
      const id=c.req.param('id'),action=c.req.param('action');
      if(action==='delete')return c.json({success:true,...await service.remove(id,body.confirmation)});
      if(action==='validate')return c.json({success:true,...await service.validate(id)});
      if(action==='backtest')return c.json({success:true,draft:await service.backtest(id)});
      if(action==='apply')return c.json({success:true,...await service.apply(id,body.confirmation)});
      return c.json({success:false,message:'未知操作'},404);
    } catch(error){if(error instanceof Error&&error.name==='BodyLimitError')throw error;return c.json({success:false,message:error instanceof Error?error.message:'操作未完成'},400);}
    finally{busy=false;}
  });
  return app;
}
