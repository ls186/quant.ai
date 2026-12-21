import { quantTimeframeMs } from "./timeframe";
import { quantExecutionHistoryBars } from "./strategies";
import { advanceShadowProtocolArm } from "./ruleShadowProtocol";
import { loadResearchFunding } from "./researchFunding";
import { capturePaperDynamicObservation } from "./paperDynamicObservation";
import { assertMarkPriceObservation } from "../services/markPriceObservation";
import { capturePaperSoftObservation } from "./paperSoftObservation";
import { quantExitAtPrice } from "./exitPolicy";
import { quantDb as db } from "./storage";
import { initRuleRegistry, loadRuleVersion, ruleHash, shadowMarketIdentity, type QuantRuleVersion } from "./ruleRegistry";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { scannerMarketDataCache } from "../services/scannerMarketDataCache";
import { getOrderBookStats } from "../scanner/filters/orderBookStats";
import { createSerialTaskScheduler, type SerialTaskScheduler } from "../utils/serialScheduler";
import { createLogger } from "../utils/loggerUtils";
import { createScannerMarketClient } from "../services/scannerMarketClient";
import { freezeSimulationInstrument, type SimulationInstrument } from "./simulationExecution";
import { completeRuleShadow, RULE_SHADOW_POLICY } from "./ruleShadowReport";
export { RULE_SHADOW_POLICY } from "./ruleShadowReport";

import { recordShadowPrecision, recordShadowExitCoverage, type ShadowState, type ShadowObservation } from "./ruleShadowEngine";
export type { ShadowObservation } from "./ruleShadowEngine";

const logger=createLogger({name:"quant-rule-shadow",level:"info"});
type ShadowProvider=(version:QuantRuleVersion)=>Promise<ShadowObservation>;
const instruments=new Map<string,SimulationInstrument>();
async function observeInstrument(contract:string,source:string):Promise<SimulationInstrument|null>{
  const key=`${source}:${contract}`,began=Date.now(),cached=instruments.get(key);
  if(cached&&began>=cached.observedAt&&began-cached.observedAt<10000)return cached;
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    // A slow metadata endpoint must not hold existing exits behind the quote window.
    const info=await Promise.race([createScannerMarketClient().getContractInfo(contract),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("合约数量约束读取超时")),2000);})]);
    if(source!==shadowMarketIdentity()||Date.now()-began>15000)throw new Error("合约数据源变化或读取超时");
    const frozen=freezeSimulationInstrument(info,contract,source,began);
    if(instruments.size>=100)instruments.clear();
    instruments.set(key,frozen);return frozen;
  }catch(error){
    instruments.delete(key);logger.warn({contract,source,error:String(error)},"影子合约数量约束读取失败，暂停新开仓");return null;
  }finally{clearTimeout(timer);}
}
async function observe(version:QuantRuleVersion):Promise<ShadowObservation> {
  const source=shadowMarketIdentity(),began=Date.now(),contract=`${version.symbol}_USDT`;
  const instrumentPromise=observeInstrument(contract,source);
  const [raw,hourly,ticker,book,instrument]=await Promise.all([
    scannerMarketDataCache.getCandles(contract,version.timeframe,quantExecutionHistoryBars(version.timeframe)+1),version.timeframe==="1m"?Promise.resolve([]):scannerMarketDataCache.getCandles(contract,"1h",80),
    scannerMarketDataCache.getTicker(contract,undefined,{maxAgeMs:0}),
    instrumentPromise.then(info=>getOrderBookStats(version.symbol,20,0,info?.info.quantoMultiplier??0)),
    instrumentPromise,
  ]);
  if(Date.now()-began>15000||source!==shadowMarketIdentity())throw new Error("影子行情耗时过长或数据源发生变化");
  return {observedAt:Date.now(),source,raw,hourly,instrument,quote:{...(version.timeframe==="1m"?{requestedAt:began}:{}),price:ticker.price,bid:book.bidTop,ask:book.askTop,
    bidDepth:book.bidDepthNotional10Bps,askDepth:book.askDepthNotional10Bps}};
}
const FLAT_SHADOW_TICK_INTERVAL_MS = 15000;
/**
 * When both candidate and baseline arms are flat and mid-bar, throttle ticks to 15s
 * (half of maximumGapMs=30s) to cut shadow tick storage by ~66% with zero gaps or bar-close delay.
 */
export function shouldSkipFlatShadowTick(
  run: { status?: unknown; last_tick?: unknown; state_json?: unknown },
  timeframe: "1m" | "5m" | "15m",
  nowMs: number,
  flatIntervalMs = FLAT_SHADOW_TICK_INTERVAL_MS,
): boolean {
  if (run.status !== "running") return false;
  const lastTick = Number(run.last_tick || 0);
  if (!Number.isSafeInteger(lastTick) || lastTick <= 0) return false;
  const elapsed = nowMs - lastTick;
  if (elapsed < 0 || elapsed >= Math.min(flatIntervalMs, RULE_SHADOW_POLICY.maximumGapMs - 5000)) return false;
  const barMs = quantTimeframeMs(timeframe);
  if (Math.floor(nowMs / barMs) !== Math.floor(lastTick / barMs)) return false;
  try {
    const state = JSON.parse(String(run.state_json || "{}"));
    return !state?.candidate?.position && !state?.baseline?.position;
  } catch {
    return false;
  }
}
let inflight:Promise<void>|undefined;
export function refreshRuleShadows(provider:ShadowProvider=observe) {
  return inflight ||= tick(provider).finally(()=>{inflight=undefined;});
}
async function tick(provider:ShadowProvider) {
  await initRuleRegistry();
  const runs=await db.execute("SELECT * FROM quant_rule_shadow_runs WHERE status IN ('running','stopping') ORDER BY started_at");
  for(const run of runs.rows) {
    try {
      const version=await loadRuleVersion(String(run.version_id));
      if (provider === observe && shouldSkipFlatShadowTick({status:run.status, last_tick:run.last_tick, state_json:run.state_json}, version.timeframe, Date.now())) continue;
      const input=await provider(version);
      if(input.source!==run.source||input.source!==shadowMarketIdentity())throw new Error("影子试验行情环境不匹配");
      const observationStartedAt=input.observedAt;
      // A candle fetched while open must not become a closed input during slow exit capture.
      input.raw=closedRegimeCandles(input.raw,quantTimeframeMs(version.timeframe),observationStartedAt);
      input.hourly=version.timeframe==="1m"?[]:closedRegimeCandles(input.hourly,3600000,observationStartedAt);
      const state:ShadowState=JSON.parse(String(run.state_json));
      if(!state.candidate||!state.baseline||!Number.isInteger(state.errors)||!Number.isInteger(state.gaps))throw new Error("影子状态损坏");
      const started=(await db.execute({sql:"SELECT payload FROM quant_rule_audit WHERE id=? AND action='shadow_started'",args:[`shadow-start:${run.id}`]})).rows[0];
      if(started||state.protocol===5) {
        const init=started?JSON.parse(String(started.payload)).accountInitialization:null;
        if(state.protocol!==5||!init)throw new Error("影子账户协议不能降级或缺少启动审计");
        for(const name of ["candidate","baseline"] as const){
          const a=state.accounts?.[name];
          if(!a||ruleHash({source:a.source,contract:a.contract,startedAt:a.startedAt,initialEquity:a.initialEquity,policy:a.policy})!==ruleHash(init))
            throw new Error("影子账户初始配置与不可变审计不一致");
        }
      }
      const protocol=state.protocol===5?5:state.protocol===4?4:state.protocol===3?3:2;
      let stopping=version.timeframe!=="15m"||run.status==="stopping"||input.observedAt-Number(run.started_at)>=RULE_SHADOW_POLICY.maximumDays*86400000;
      if(protocol===5&&provider===observe) {
        let fundingTimer:ReturnType<typeof setTimeout>|undefined;
        try {
          input.funding=await Promise.race([loadResearchFunding(version.symbol,Number(run.started_at),Date.now()),
            new Promise<never>((_,reject)=>{fundingTimer=setTimeout(()=>reject(new Error("影子账户资金费读取超时")),2000);})]);
        }catch(error){input.funding=null;logger.warn({runId:run.id,error:String(error)},"影子账户资金费缺失，保留退出并暂停新增风险");}
        finally{clearTimeout(fundingTimer);}
      }
      if(protocol>=4 && provider===observe) {
        input.exits={};
        input.marketObservedAt=observationStartedAt;
        const contract=`${version.symbol}_USDT`;
        input.priceEvidence={protocol:1,contract,source:input.source,fallback:"mark_unavailable"};
        let timer:ReturnType<typeof setTimeout>|undefined;
        try {
          const mark=await Promise.race([createScannerMarketClient().getFuturesMarkPrice(contract),
            new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("影子标记价读取超时")),2000);})]);
          assertMarkPriceObservation(mark,contract,input.source,Date.now());
          input.priceEvidence={protocol:1,contract,source:input.source,mark};
        }catch(error){logger.warn({runId:run.id,error:String(error)},"影子标记价缺失，保留固定退出并暂停新增风险");}
        finally{clearTimeout(timer);}
        const triggerPrice=input.priceEvidence.mark?.price??input.quote.price;
        for(const name of ["candidate","baseline"] as const) {
          const p=state[name].position;
          if(!input.priceEvidence.mark||!p||stopping||state.accounts?.[name]?.halt||p.exitLifecycle?.state.pendingFullExitReason||quantExitAtPrice(p.policy,triggerPrice,Date.now(),p.openedAt+p.policy.maxHoldingHours*3600000))continue;
          try {input.exits[name]={soft:await capturePaperSoftObservation({symbol:version.symbol,side:p.signal.side,entry:p.entry,
            price:triggerPrice,leverage:version.config.leverage,closedPercent:p.exitLifecycle?.state.closedPercent??0,
            extremeStop:p.policy.extremeRoiPercent,source:input.source})};}
          catch(error){logger.warn({runId:run.id,arm:name,error:String(error)},"影子软观察失败，保留固定退出并记录覆盖缺口");}
          try {
            const dynamic=await capturePaperDynamicObservation({symbol:version.symbol,side:p.signal.side,entry:p.entry,
              price:triggerPrice,leverage:version.config.leverage,source:input.source});
            input.exits[name]={...input.exits[name],dynamic};
          }catch(error){logger.warn({runId:run.id,arm:name,error:String(error)},"影子动态观察失败，保留固定退出并记录覆盖缺口");}
        }
        input.observedAt=Date.now();
        if(input.priceEvidence.mark)try {
          assertMarkPriceObservation(input.priceEvidence.mark,contract,input.source,input.observedAt);
        }catch(error){
          input.priceEvidence={protocol:1,contract,source:input.source,fallback:"mark_unavailable"};input.exits={};
          logger.warn({runId:run.id,error:String(error)},"影子软观察期间标记价过期，保留固定退出");
        }
        if(input.observedAt-observationStartedAt>15000)throw new Error("影子退出观察耗时过长，报价过期");
        if(input.source!==shadowMarketIdentity())throw new Error("影子退出观察期间来源变化");
      }
      const now=input.observedAt;
      stopping ||= now-Number(run.started_at)>=RULE_SHADOW_POLICY.maximumDays*86400000;
      if(!Number.isSafeInteger(now)||now<Number(run.started_at)||now<=Number(run.last_tick||0)||
        ![input.quote.price,input.quote.bid,input.quote.ask].every(n=>Number.isFinite(n)&&n>0)||
        ![input.quote.bidDepth,input.quote.askDepth].every(n=>Number.isFinite(n)&&(Number(state.protocol)>=3?n>=0:n>0))||input.quote.ask<input.quote.bid)throw new Error("影子行情报价或时间无效");
      input.raw=closedRegimeCandles(input.raw,quantTimeframeMs(version.timeframe),input.marketObservedAt??now);
      input.hourly=version.timeframe==="1m"?[]:closedRegimeCandles(input.hourly,3600000,input.marketObservedAt??now);
      if(now-Number(run.last_tick||run.started_at)>RULE_SHADOW_POLICY.maximumGapMs)state.gaps++;
      recordShadowPrecision(state,version,input);
      const candidate=advanceShadowProtocolArm(state,"candidate",version,input,Number(run.started_at),stopping,protocol);
      const baseline=advanceShadowProtocolArm(state,"baseline",version,input,Number(run.started_at),stopping,protocol);
      recordShadowExitCoverage(state,[...candidate.events,...baseline.events]);
      const series={raw:input.raw,hourly:input.hourly,...(protocol>=3?{instrument:input.instrument??null}:{}),...(protocol>=4?{exits:input.exits??{},...(input.priceEvidence?{priceEvidence:input.priceEvidence}:{}),...(input.marketObservedAt!==undefined?{marketObservedAt:input.marketObservedAt}:{})}:{}),...(protocol===5?{funding:input.funding??null}:{})},hash=ruleHash(series),sequence=Number(run.revision)+1;
      const tx=await db.transaction("write");
      try {
        const claim=await tx.execute({sql:"UPDATE quant_rule_shadow_runs SET state_json=?,last_tick=?,error=NULL,revision=revision+1 WHERE id=? AND revision=? AND status=?",
          args:[JSON.stringify(state),now,run.id,run.revision,run.status]});
        if(!claim.rowsAffected)continue;
        const encoded=JSON.stringify(series),savedInput=(await tx.execute({sql:"SELECT payload FROM quant_rule_shadow_inputs WHERE hash=?",args:[hash]})).rows[0];
        if(savedInput&&savedInput.payload!==encoded)throw new Error("影子行情输入摘要对应不同内容");
        if(!savedInput)await tx.execute({sql:"INSERT INTO quant_rule_shadow_inputs(hash,payload) VALUES(?,?)",args:[hash,encoded]});
        await tx.execute({sql:"INSERT INTO quant_rule_shadow_ticks VALUES(?,?,?,?,?)",args:[run.id,sequence,now,hash,JSON.stringify({protocol,stopping,quote:input.quote,source:input.source,
          events:[...candidate.events,...baseline.events],trades:[...candidate.trades,...baseline.trades]})]});
        for(const trade of [...candidate.trades,...baseline.trades])await tx.execute({sql:"INSERT INTO quant_rule_shadow_trades VALUES(?,?,?,?,?,?,?)",
          args:[run.id,trade.arm,trade.entryBar,trade.entryTime,trade.exitTime,trade.pnl,JSON.stringify(trade)]});
        if(stopping && (protocol<4 || (!state.candidate.position && !state.baseline.position))) {
          await completeRuleShadow(tx,{id:run.id,version_id:run.version_id,started_at:run.started_at},state,now);
        }
        await tx.commit();
      }finally{tx.close();}
    }catch(error) {
      await db.batch([
        {sql:"UPDATE quant_rule_shadow_runs SET error=?,state_json=json_set(state_json,'$.errors',COALESCE(json_extract(state_json,'$.errors'),0)+1),revision=revision+1 WHERE id=? AND revision=?",
          args:[String(error).slice(0,2000),run.id,run.revision]},
        {sql:"INSERT INTO quant_rule_audit SELECT ?,?,'shadow_observation_failed',?,? WHERE changes()=1",
          args:[`shadow-error:${run.id}:${run.revision}`,run.version_id,JSON.stringify({runId:run.id,revision:Number(run.revision)+1,error:String(error).slice(0,2000)}),Date.now()]},
      ],"write");
      logger.warn({runId:run.id,error:String(error)},"规则影子观察失败，保留试验与持仓状态");
    }
  }
}
let scheduler:SerialTaskScheduler|undefined;
export function startRuleShadowMonitor() {
  if(scheduler)return;
  scheduler=createSerialTaskScheduler({
    name:"quant-rule-shadow",
    intervalMs:5000,
    task:async()=>{
      const active = await db.execute("SELECT COUNT(*) AS cnt FROM quant_rule_shadow_runs WHERE status IN ('running','stopping')").catch(() => ({ rows: [] as any[] }));
      const count = Number((active.rows[0] as any)?.cnt || 0);
      if (count === 0) {
        scheduler?.updateInterval(60_000);
        return;
      }
      scheduler?.updateInterval(5_000);
      await refreshRuleShadows();
    },
    onError:error=>logger.error("规则影子监控失败",error),
  });
  scheduler.start({runImmediately:true});
}
export function stopRuleShadowMonitor(){scheduler?.stop();scheduler=undefined;}
