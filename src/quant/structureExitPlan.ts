import {z} from 'zod';
import {createHash} from 'node:crypto';
import {closedRegimeCandles} from '../utils/closedRegimeCandles';
import {candleOpenTimeMs} from '../utils/candleTiming';

const actionSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('review'),timeoutMs:z.number().int().min(1000).max(3600000),onTimeout:z.literal('alert'),
    maxPercentage:z.number().finite().positive().max(100).optional()}).strict(),
  z.object({kind:z.literal('reduce'),percentage:z.number().positive().lt(100)}).strict(),
  z.object({kind:z.literal('close')}).strict(),
]);
const conditionSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('price'),price:z.number().finite().positive()}).strict(),
  z.object({kind:z.literal('ema'),period:z.number().int().min(2).max(100)}).strict(),
]);
export const structureExitPlanSchema=z.object({
  version:z.union([z.literal(1),z.literal(2)]),mode:z.enum(['observe','execute']),side:z.enum(['long','short']),
  rules:z.array(z.object({id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    timeframe:z.enum(['15m','1h','4h']),confirmations:z.number().int().min(1).max(5),
    maxDataAgeMs:z.number().int().min(1000).max(86400000),condition:conditionSchema,action:actionSchema,
  }).strict()).min(1).max(8),
}).strict().superRefine((plan,ctx)=>{
  if((plan.version===1 && plan.mode!=='observe') || (plan.version===2 && plan.mode!=='execute'))
    ctx.addIssue({code:'custom',message:'结构计划版本与执行模式不一致'});
  if(plan.version===2 && plan.rules.some(rule=>rule.action.kind==='review' && rule.action.maxPercentage===undefined))
    ctx.addIssue({code:'custom',message:'可执行结构复核必须冻结最大减仓比例'});
  if(new Set(plan.rules.map(rule=>rule.id)).size!==plan.rules.length) ctx.addIssue({code:'custom',message:'结构退出规则 ID 重复'});
});
export type StructureExitPlan=z.infer<typeof structureExitPlanSchema>;

/** v1 EMA: exactly 3 * period + confirmations - 1 closed bars, SMA seed followed by EMA. */
export function structureExitHistoryBars(rule:StructureExitPlan['rules'][number]):number {
  return (rule.condition.kind==='ema'?3*rule.condition.period:1)+rule.confirmations-1;
}

export function structureExitPlanHash(plan:StructureExitPlan):string {
  return createHash('sha256').update(JSON.stringify(structureExitPlanSchema.parse(plan))).digest('hex');
}

export function validateStructureExitPlan(value:unknown,side:'long'|'short'):StructureExitPlan {
  const plan=structureExitPlanSchema.parse(value);
  if(plan.side!==side) throw new Error('结构退出计划方向与仓位不一致');
  return plan;
}

/** Observation only: no exchange, AI, timer or database side effects. Confirmations count closed bars, not polls. */
export function observeStructureExitPlan(input:{plan:unknown;side:'long'|'short';environment:string;positionUid:string;
  now:number;candles:Partial<Record<'15m'|'1h'|'4h',unknown[]>>;lastObservedBars?:Record<string,number>}) {
  const plan=validateStructureExitPlan(input.plan,input.side);
  const planHash=structureExitPlanHash(plan);
  if(!/^(binance|okx|gate):(testnet|live):[a-f0-9]{24}$/.test(input.environment) || !input.positionUid ||
    !Number.isSafeInteger(input.now) || input.now<=0) throw new Error('结构观察缺少有效账户、仓位或时间');
  return plan.rules.map(rule=>{
    const base={protocol:1 as const,mode:plan.mode,environment:input.environment,positionUid:input.positionUid,
      ruleId:rule.id,planVersion:plan.version,planHash,observedAt:input.now,action:rule.action,executed:false as const};
    try {
      const duration={'15m':900000,'1h':3600000,'4h':14400000}[rule.timeframe];
      const minimum=structureExitHistoryBars(rule);
      const rows=closedRegimeCandles(input.candles[rule.timeframe]||[],duration,input.now,minimum).slice(-minimum);
      const closedAt=candleOpenTimeMs(rows.at(-1))!+duration;
      if(input.now-closedAt>rule.maxDataAgeMs) throw new Error('structure_market_data_stale');
      if(rows.some(row=>Number(row.h)<Math.max(Number(row.o),Number(row.c),Number(row.l)) ||
        Number(row.l)>Math.min(Number(row.o),Number(row.c)))) throw new Error('structure_invalid_ohlc');
      const observationKey=JSON.stringify([input.environment,input.positionUid,planHash,rule.id]);
      const triggerKey=JSON.stringify([input.environment,input.positionUid,planHash,rule.id,closedAt]);
      const previous=input.lastObservedBars?.[observationKey];
      if(previous!==undefined && (!Number.isSafeInteger(previous) || previous>closedAt)) throw new Error('structure_observation_out_of_order');
      if(previous===closedAt) return {...base,status:'duplicate' as const,closedAt,triggerKey,observationKey,reason:'同一收盘线不重复观察'};
      const closes=rows.map(row=>Number(row.c));
      const thresholds:number[]=[];
      if(rule.condition.kind==='price') thresholds.push(...closes.map(()=>rule.condition.kind==='price'?rule.condition.price:NaN));
      else {
        const period=rule.condition.period,alpha=2/(period+1);
        let ema=closes.slice(0,period).reduce((sum,value)=>sum+value,0)/period;
        for(let i=0;i<closes.length;i++) {
          if(i<period-1) thresholds.push(NaN);
          else {if(i>=period) ema=alpha*closes[i]+(1-alpha)*ema;thresholds.push(ema);}
        }
      }
      const evidence=closes.slice(-rule.confirmations).map((close,index)=>({
        close,threshold:thresholds[thresholds.length-rule.confirmations+index]}));
      const triggered=evidence.every(bar=>input.side==='long'?bar.close<bar.threshold:bar.close>bar.threshold);
      return {...base,status:triggered?'triggered' as const:'clear' as const,closedAt,triggerKey,observationKey,evidence,
        reason:triggered?'已收盘结构条件满足；仅记录观察，不执行退出':'已收盘结构条件未满足'};
    } catch(error) {return {...base,status:'unavailable' as const,reason:error instanceof Error?error.message:String(error)};}
  });
}
