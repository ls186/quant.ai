/** Real local API/scanner/risk services in the caller's isolated, network-guarded test process. */
import assert from 'node:assert/strict';
import type {AsyncLocalStorage} from 'node:async_hooks';

export async function startMinuteServiceLoad(tags:AsyncLocalStorage<string>,allowLocal:(origin:string)=>void) {
  assert.equal(process.env.BINANCE_USE_TESTNET,'true');
  assert(process.env.DATABASE_URL?.includes('minute-scalp-readiness-'));
  const {saveScannerConfig}=await import('../../../src/scanner/config');
  await saveScannerConfig({wsEnabled:false,restEnabled:true,scalpQuantEnabled:false});
  const {getMarketScanner}=await import('../../../src/scanner/marketScanner');
  const {startRiskCoordinator,stopRiskCoordinator}=await import('../../../src/scheduler/riskCoordinator');
  const {createApiRoutes}=await import('../../../src/api/routes');
  const {createAdaptorServer}=await import('@hono/node-server');
  const app=createApiRoutes();
  const server=createAdaptorServer({fetch:(request,...args)=>request.method==='GET'
    ? tags.run('api',()=>app.fetch(request,...args)):Promise.resolve(new Response('Read-only test service',{status:405}))});
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const address=server.address();assert(address&&typeof address!=='string');
  const origin=`http://127.0.0.1:${address.port}`;allowLocal(origin);
  const scanner=getMarketScanner();
  await tags.run('scanner',()=>scanner.start());
  tags.run('risk',()=>startRiskCoordinator());
  const apiSamples:{path:string;status?:number;durationMs:number;error?:string}[]=[];
  let stopping=false;
  const polling=tags.run('dashboard',async()=>{
    while(!stopping){
      await Promise.all(['/api/healthz','/api/account','/api/positions','/api/scanner/status'].map(async path=>{
        const start=performance.now();
        try{const response=await fetch(origin+path,{signal:AbortSignal.timeout(15000)});await response.text();
          apiSamples.push({path,status:response.status,durationMs:performance.now()-start});}
        catch(error){apiSamples.push({path,durationMs:performance.now()-start,error:String(error)});}
      }));
      if(!stopping)await new Promise(resolve=>setTimeout(resolve,5000));
    }
  });
  return {origin,apiSamples,snapshot:()=>scanner.getStats(),async stop(){
    stopping=true;scanner.stop();stopRiskCoordinator();await polling;
    if('closeAllConnections' in server&&typeof server.closeAllConnections==='function')server.closeAllConnections();
    await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    scanner.dispose();
  }};
}
