import { Hono, type Context } from 'hono';
import type { Client } from '@libsql/client';
import { readAiEfficiency } from '../quant/aiEfficiency';

export function createAiEfficiencyRoutes(db: Client, authorize: (context: Context) => Response | undefined) {
  const app = new Hono();
  app.get('/',async c=>{
    const denied=authorize(c);if(denied)return denied;
    try {
      // Relative dashboard windows use the server clock, never the browser clock.
      const hoursQuery=c.req.query('hours');
      const hours=hoursQuery===undefined?undefined:Number(hoursQuery);
      if(hours!==undefined&&(!Number.isInteger(hours)||hours<1||hours>168||c.req.query('from')!==undefined||c.req.query('to')!==undefined))
        throw new Error('invalid_ai_efficiency_window');
      const to=c.req.query('to')||new Date().toISOString();
      if(!Number.isFinite(Date.parse(to)))throw new Error('invalid_ai_efficiency_window');
      const from=c.req.query('from')||new Date(Date.parse(to)-(hours??24)*3600000).toISOString();
      return c.json({success:true,report:await readAiEfficiency(db,{from,to})});
    }catch(error){
      const reason=error instanceof Error?error.message:'';
      if(reason==='ai_efficiency_busy')c.header('Retry-After','1');
      const status=reason==='invalid_ai_efficiency_window'?400:reason==='ai_efficiency_window_too_large'?413:reason==='ai_efficiency_busy'?503:500;
      return c.json({success:false,message:status===500?'ai_efficiency_read_failed':reason},status);
    }
  });return app;
}
