/** Test instrumentation only. Never records signed URLs, headers, balances or credentials. */
export type SmokeLatencySample = {
  stage: string; startedAt: number; startedMono: number; durationMs: number; ok: boolean;
  status?: number; error?: string; order?: {id:string;symbol:string;side:string;status:string;executedQty:string;exchangeTime?:number};
};

export function latencySummary(samples: SmokeLatencySample[]) {
  return [...new Set(samples.map(s=>s.stage))].map(stage=>{
    const group=samples.filter(s=>s.stage===stage),times=group.filter(s=>s.ok).map(s=>s.durationMs).sort((a,b)=>a-b);
    const percentile=(p:number)=>times.length?times[Math.ceil(times.length*p)-1]:null;
    return {stage,count:group.length,failures:group.filter(s=>!s.ok).length,p50Ms:percentile(.5),p95Ms:percentile(.95),maxMs:times.at(-1)??null};
  });
}

export function createSmokeLatency(transport: typeof fetch) {
  const samples: SmokeLatencySample[]=[];
  async function measure<T>(stage:string,fn:()=>Promise<T>):Promise<T> {
    const sample:SmokeLatencySample={stage,startedAt:Date.now(),startedMono:performance.now(),durationMs:0,ok:false};
    samples.push(sample);
    try {const result=await fn();sample.ok=!(result&&typeof result==='object'&&'success' in result&&result.success===false);return result;}
    catch(error){sample.error=error instanceof Error?error.name:'UnknownError';throw error;}
    finally{sample.durationMs=performance.now()-sample.startedMono;}
  }
  const fetchMeasured:typeof fetch=async(input,init)=>{
    const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
    const method=(init?.method||(input instanceof Request?input.method:'GET')).toUpperCase();
    const sample:SmokeLatencySample={stage:`${method} ${url.pathname}`,startedAt:Date.now(),startedMono:performance.now(),durationMs:0,ok:false};
    samples.push(sample);
    try {
      const response=await transport(input,init);
      sample.status=response.status;
      // Include receipt body time. Clone leaves the application's validation/normalization unchanged.
      const receipt=await response.clone().json();
      sample.ok=response.ok&&!(typeof receipt?.code==='number'&&receipt.code<0);
      if(url.pathname==='/fapi/v1/order'&&receipt?.orderId!==undefined){
        sample.order={id:String(receipt.orderId),symbol:String(receipt.symbol),side:String(receipt.side),
          status:String(receipt.status),executedQty:String(receipt.executedQty),exchangeTime:receipt.updateTime};
      }
      return response;
    }catch(error){sample.error=error instanceof Error?error.name:'UnknownError';throw error;}
    finally{sample.durationMs=performance.now()-sample.startedMono;}
  };
  const snapshot=()=>({samples,summary:latencySummary(samples),orders:samples.filter(s=>s.stage==='POST /fapi/v1/order'&&s.order).map(post=>{
    const filled=samples.find(s=>s.ok&&s.order?.id===post.order!.id&&s.order?.symbol===post.order!.symbol&&s.order?.status==='FILLED'&&s.startedMono>=post.startedMono);
    return {orderId:post.order!.id,symbol:post.order!.symbol,side:post.order!.side,ackMs:post.durationMs,
      observedFilledMs:filled?filled.startedMono+filled.durationMs-post.startedMono:null,
      // Local elapsed includes polling and network; exchange timestamps are not a calibrated latency clock.
      submittedAt:post.startedAt,filledObservedAt:filled?filled.startedAt+filled.durationMs:null};
  })});
  return {fetch:fetchMeasured,measure,snapshot};
}
