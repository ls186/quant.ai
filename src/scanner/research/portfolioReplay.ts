import { createHash } from "node:crypto";
import { DEFAULT_QUANT_CONFIG, validateQuantConfig, type QuantConfig, type QuantSignal } from "../../quant/strategies";
import { allocateQuantRisk, exposure, rankQuantCandidates, resolveQuantDirectionConflict } from "../../quant/portfolio";
import { quantCorrelation } from "../../quant/correlation";
import { assessCandidateExecution, assessCandidateQuantity } from "../../quant/candidateExecution";
import { createQuantExitPolicy, quantExitAtPrice, quantExitInBar, type QuantExitRisk } from "../../quant/exitPolicy";
import { sizeQuantSimulation, validateSimulationInstrument, type SimulationInstrument } from "../../quant/simulationExecution";
import { evaluateScannerExecutionBook } from "../../services/scannerExecutionGuard";
import { assertMinuteScalpBook } from "../../quant/minuteScalp";
import { bookImbalance } from "../../quant/microstructure";
import { researchFundingCash, validateResearchFunding, type ResearchFunding } from "../../quant/researchFunding";
import type { OhlcvCandle } from "../../backtesting/intelligentBacktest";

type Book = { bids: {p:number;s:number}[]; asks: {p:number;s:number}[] };
export type PortfolioCandidate = {
  id: string; signal: QuantSignal;
  /** Raw contract quantities; converted by the frozen instrument multiplier. */
  quote?: {source:string;requestedAt:number;receivedAt:number;book:Book};
  instrument?: SimulationInstrument;
};
export type PortfolioReplayInput = {
  protocol:1; dataKind:"synthetic_fixture"|"historical_snapshot"; source:string;
  config:QuantConfig; exitRisk:QuantExitRisk; initialCashUsdt:number;
  modelCostBpsPerTrade:number;
  /** Complete aligned 1m bars per symbol; input candidates are frozen upstream outputs. */
  candles:Record<string,OhlcvCandle[]>;
  funding:Record<string,ResearchFunding>;
  frames:Array<{at:number;entriesAllowed:boolean;candidates:PortfolioCandidate[]}>;
};
const stages=["account","direction","ranking","source","liquidity","quote_cost","quantity","capacity","correlation","allocation","fill","exit_protection"] as const;
type Stage=typeof stages[number];
type Audit={id:string;symbol:string;at:number;stages:Record<Stage,{status:"pass"|"reject"|"not_evaluated";reason:string}>;
  opened:boolean;details:Record<string,unknown>};
type Position={candidate:PortfolioCandidate;entry:number;quantity:number;margin:number;entryFee:number;modelCost:number;
  openedAt:number;expiresAt:number;policy:ReturnType<typeof createQuantExitPolicy>;funding:number;best:number;worst:number};

/** Offline paper model. This does not authorize live orders or certify upstream discovery/AI/account controls. */
export async function replayPortfolio(input:PortfolioReplayInput,costFactor:1|2=1) {
  if(input.protocol!==1||!["synthetic_fixture","historical_snapshot"].includes(input.dataKind)||
    !/^(binance|okx|gate):(live|testnet)$/.test(input.source)||![1,2].includes(costFactor)||
    !Number.isFinite(input.initialCashUsdt)||input.initialCashUsdt<=0||
    !Number.isFinite(input.modelCostBpsPerTrade)||input.modelCostBpsPerTrade<0)throw new Error("invalid_portfolio_input");
  if(!input.config||Object.keys(DEFAULT_QUANT_CONFIG).some(key=>!Object.hasOwn(input.config,key)))throw new Error("complete_config_required");
  const saved=validateQuantConfig(input.config);
  if(saved.execution!=="paper"||saved.selection!=="rules")throw new Error("offline_paper_rules_only");
  const c={...saved,feeBpsPerSide:saved.feeBpsPerSide*costFactor,slippageBpsPerSide:saved.slippageBpsPerSide*costFactor,
    maxSpreadBps:saved.maxSpreadBps*costFactor};
  if(!input.exitRisk||!Number.isFinite(input.exitRisk.extremeRoiPercent)||input.exitRisk.extremeRoiPercent>=0||
    !Number.isFinite(input.exitRisk.maxHoldingHours)||input.exitRisk.maxHoldingHours<=0)throw new Error("invalid_exit_risk");
  const symbols=Object.keys(input.candles).sort();
  if(!symbols.length||symbols.length>50||symbols.some(s=>!/^[A-Z0-9]+$/.test(s)))throw new Error("invalid_universe");
  const first=input.candles[symbols[0]];
  if(!first.length||first.length>10000)throw new Error("invalid_bar_count");
  const from=first[0].timestamp,through=first.at(-1)!.timestamp+60000;
  for(const symbol of symbols){
    const bars=input.candles[symbol];
    if(bars.length!==first.length)throw new Error("unaligned_portfolio_windows");
    for(const [i,b] of bars.entries())if(![b.timestamp,b.open,b.high,b.low,b.close,b.volume].every(Number.isFinite)||
      b.timestamp!==from+i*60000||b.timestamp%60000!==0||Math.min(b.open,b.high,b.low,b.close)<=0||b.volume<0||
      b.high<Math.max(b.open,b.close)||b.low>Math.min(b.open,b.close))throw new Error("invalid_or_gapped_portfolio_candles");
    const fund=input.funding[symbol];
    if(!fund||fund.source!==input.source||fund.contract!==`${symbol}_USDT`)throw new Error("funding_coverage_required");
    validateResearchFunding(fund,from,through);
  }
  const frames=new Map<number,PortfolioReplayInput["frames"][number]>(),ids=new Set<string>();
  for(const frame of input.frames){
    if(!Number.isSafeInteger(frame.at)||frame.at<from||frame.at>=through||(frame.at-from)%60000!==0||
      typeof frame.entriesAllowed!=="boolean"||frames.has(frame.at))throw new Error("invalid_portfolio_frame");
    frames.set(frame.at,frame);
    for(const candidate of frame.candidates){
      const s=candidate.signal;
      if(!candidate.id||ids.has(candidate.id)||!s||!symbols.includes(s.symbol)||!c.strategies.includes(s.strategy)||
        !["long","short"].includes(s.side)||!Number.isSafeInteger(s.barClose)||s.barClose>frame.at||
        !Number.isSafeInteger(s.expiresAt)||s.expiresAt<=s.barClose||!Number.isFinite(s.maxHoldingHours)||s.maxHoldingHours<=0||
        !Number.isFinite(s.edgeBps)||![s.entry,s.stopPct,s.targetPct].every(n=>Number.isFinite(n)&&n>0))
        throw new Error("invalid_or_duplicate_candidate");
      ids.add(candidate.id);
    }
  }
  let cash=input.initialCashUsdt,day=-1,dayLoss=0,peak=input.initialCashUsdt,maxDrawdown=0,peakMargin=0;
  const positions=new Map<string,Position>(),audits:Audit[]=[],trades:any[]=[],equity:any[]=[];
  const signalClaims=new Set<string>();
  const charge=(amount:number)=>{cash-=amount;dayLoss+=Math.max(0,amount);};
  const close=(symbol:string,raw:number,at:number,reason:string)=>{
    const p=positions.get(symbol)!,sign=p.candidate.signal.side==="long"?1:-1;
    const price=raw*(1-sign*(c.slippageBpsPerSide+c.maxSpreadBps/2)/10000);
    const gross=sign*(price-p.entry)*p.quantity,fee=price*p.quantity*c.feeBpsPerSide/10000;
    cash+=gross;charge(fee);dayLoss+=Math.max(0,-gross);
    const net=gross-p.entryFee-fee+p.funding-p.modelCost,notional=p.entry*p.quantity;
    trades.push({id:p.candidate.id,symbol,side:p.candidate.signal.side,entryTime:p.openedAt,exitTime:at,
      entry:p.entry,exit:price,quantity:p.quantity,margin:p.margin,reason,netPnlUsdt:net,
      netBps:net/notional*10000,feesUsdt:p.entryFee+fee,fundingUsdt:p.funding,modelCostUsdt:p.modelCost,
      mfeBps:Math.max(0,sign*((sign===1?Math.max(p.best,raw):Math.min(p.best,raw))/p.entry-1))*10000,
      maeBps:Math.max(0,-sign*((sign===1?Math.min(p.worst,raw):Math.max(p.worst,raw))/p.entry-1))*10000});
    positions.delete(symbol);
  };
  for(let i=0;i<first.length;i++){
    const at=from+i*60000,currentDay=Math.floor((at+28800000)/86400000);
    if(day!==currentDay){day=currentDay;dayLoss=0;}
    // Only exits known at the OPEN can release funds to this batch. Intrabar proceeds are unavailable.
    for(const [symbol,p] of [...positions]){
      const bar=input.candles[symbol][i],opening=quantExitAtPrice(p.policy,bar.open,at,p.expiresAt);
      // Match native OHLC policy: even a favorable target gap cannot beat this bar's adverse stop.
      const exit=opening?.reason==="take_profit"?undefined:opening;
      for(const event of input.funding[symbol].events.filter(e=>e.t===at)){
        const f=researchFundingCash(event,p.candidate.signal.side,p.quantity,{high:bar.open,low:bar.open},!!exit,costFactor).cash;
        cash+=f;dayLoss+=Math.max(0,-f);p.funding+=f;
      }
      if(exit){
        close(symbol,exit.price,at,exit.reason);
      }
    }
    const frame=frames.get(at),batch:PortfolioCandidate[]=[];
    const makeAudit=(candidate:PortfolioCandidate)=>{
      const audit:Audit={id:candidate.id,symbol:candidate.signal.symbol,at,opened:false,details:{},
        stages:Object.fromEntries(stages.map(s=>[s,{status:"not_evaluated",reason:"upstream_stopped"}])) as Audit["stages"]};
      audits.push(audit);return audit;
    };
    const byId=new Map<string,Audit>();
    for(const candidate of frame?.candidates??[]){
      const a=makeAudit(candidate);byId.set(candidate.id,a);
      a.stages.account={status:frame!.entriesAllowed?"pass":"reject",reason:frame!.entriesAllowed?"frozen_account_allows":"account_halted"};
      if(frame!.entriesAllowed)batch.push(candidate);
    }
    const kept:PortfolioCandidate[]=[];
    for(const symbol of [...new Set(batch.map(x=>x.signal.symbol))]){
      const group=batch.filter(x=>x.signal.symbol===symbol);
      const resolved=resolveQuantDirectionConflict(group.map(x=>x.signal),c);
      for(const candidate of group){
        const accepted=resolved.kept.includes(candidate.signal);
        byId.get(candidate.id)!.stages.direction={status:accepted?"pass":"reject",reason:accepted?"direction_resolved":"direction_conflict"};
        if(accepted)kept.push(candidate);
      }
    }
    // Rank at the original signal anchor, matching runtime observe mode; no hindsight resort after funding.
    const ranked=kept.flatMap(candidate=>{
      const a=byId.get(candidate.id)!;
      try {const rank=rankQuantCandidates([candidate.signal],c)[0];return [{candidate,...rank}];}
      catch(error){a.stages.ranking={status:"reject",reason:String(error)};return [];}
    }).sort((a,b)=>b.rewardRisk-a.rewardRisk||b.signal.edgeBps-a.signal.edgeBps||
      a.signal.symbol.localeCompare(b.signal.symbol,"en")||a.signal.strategy.localeCompare(b.signal.strategy,"en"));
    const claimed=new Set<string>();
    for(const [rank,item] of ranked.entries()){
      const {candidate,signal:s}=item,a=byId.get(candidate.id)!;a.details.rank=rank+1;
      a.stages.ranking={status:"pass",reason:"anchor_reward_risk_rank"};
      let active:Stage="source";
      const pass=(stage:Stage,reason="evaluated")=>{a.stages[stage]={status:"pass",reason};};
      try{
        const claim=`${s.symbol}|${s.barClose}`;
        if(signalClaims.has(claim))throw new Error("same_symbol_bar_already_claimed");
        signalClaims.add(claim);
        if(claimed.has(s.symbol))throw new Error("same_symbol_batch_reserved");claimed.add(s.symbol);
        const q=candidate.quote,inst=candidate.instrument;
        if(!q||q.source!==input.source||!inst)throw new Error("missing_or_mixed_execution_evidence");
        const info=validateSimulationInstrument(inst,`${s.symbol}_USDT`,input.source,at);
        if(info.maxLeverage!==null&&c.leverage>info.maxLeverage)throw new Error("instrument_leverage_limit");
        pass(active);active="liquidity";
        const book={bids:q.book.bids.map(l=>({p:l.p,s:l.s*info.quantoMultiplier})),
          asks:q.book.asks.map(l=>({p:l.p,s:l.s*info.quantoMultiplier}))};
        const liquidity=evaluateScannerExecutionBook(s.entry,book,s.side,{
          maxDeviationBps:Math.min(20,s.stopPct*5000),maxSpreadBps:c.maxSpreadBps,minDepthUsdt:c.minDepthUsdt});
        a.details.liquidity=liquidity;
        if(!liquidity.allowed)throw new Error(liquidity.reasonCode);
        assertMinuteScalpBook(s,bookImbalance(book));pass(active);active="quote_cost";
        const assessment=assessCandidateExecution(s,c,{...q,bid:book.bids[0].p,ask:book.asks[0].p,
          allowed:true,reasonCode:"local_book"},at);
        a.details.assessment=assessment;
        if(!assessment.allowed)throw new Error(assessment.reasonCode);
        pass(active);active="quantity";
        const quantity=assessCandidateQuantity(s,c,assessment,info,"market");
        if(!quantity.allowed)throw new Error(quantity.reasonCode);
        pass(active);active="capacity";
        const usedMargin=[...positions.values()].reduce((n,p)=>n+p.margin,0);
        const unrealized=[...positions.entries()].map(([symbol,p])=>
          (p.candidate.signal.side==="long"?1:-1)*(input.candles[symbol][i].open-p.entry)*p.quantity);
        if(positions.has(s.symbol)||positions.size>=c.maxPositions||usedMargin+c.marginUsdt>c.maxTotalMarginUsdt)
          throw new Error("position_or_margin_capacity");
        if(dayLoss+unrealized.reduce((n,v)=>n+Math.max(0,-v),0)>=c.maxDailyLossUsdt)throw new Error("daily_loss_limit");
        pass(active);active="correlation";
        const exposures=[...positions.entries()].map(([symbol,p])=>exposure(symbol,p.candidate.signal.side,p.quantity,
          p.entry,input.candles[symbol][i].open,p.policy.stopPrice,p.policy.strategyStopPrice,
          c.feeBpsPerSide,c.slippageBpsPerSide,c.maxSpreadBps,p.candidate.signal.strategy));
        // Missing hourly histories conservatively group exposures; never invent diversification.
        const correlation=await quantCorrelation(s,exposures,async()=>[],at);
        a.details.correlation=correlation;pass(active,"production_conservative_missing_history_grouping");active="allocation";
        const allocation=allocateQuantRisk(s,c,exposures,assessment.entry,c.leverage,dayLoss,correlation);
        a.details.allocation=allocation;
        const available=Math.min(cash,cash+unrealized.reduce((n,v)=>n+v,0))-usedMargin;
        const knownFundingPerNotional=input.funding[s.symbol].events.filter(e=>e.t===at).reduce((sum,event)=>{
          const payment=researchFundingCash(event,s.side,1,{high:input.candles[s.symbol][i].open,
            low:input.candles[s.symbol][i].open},true,costFactor).cash;
          return sum+Math.max(0,-payment)/assessment.entry;
        },0);
        const extraRiskPerMargin=c.leverage*(knownFundingPerNotional+input.modelCostBpsPerTrade/10000);
        const feeReserve=c.leverage*c.feeBpsPerSide/10000+extraRiskPerMargin;
        const margin=Math.min(allocation.margin,available/(1+feeReserve),
          allocation.margin>0?allocation.riskBudget/(allocation.risk/allocation.margin+extraRiskPerMargin):0);
        a.details.cashBudget={available,knownFundingPerNotional,feeReserve,margin};
        if(!(margin>0))throw new Error("shared_cash_or_risk_exhausted");
        pass(active);active="fill";
        const fill=sizeQuantSimulation(info,assessment.entry,margin,c.leverage);
        a.details.fill=fill;pass(active,"simulated_market_fill");active="exit_protection";
        const policy=createQuantExitPolicy(s,c,assessment.entry,c.leverage,{
          ...input.exitRisk,maxHoldingHours:Math.min(input.exitRisk.maxHoldingHours,s.maxHoldingHours)});
        pass(active,"native_fixed_policy");
        const entryFee=fill.notional*c.feeBpsPerSide/10000,modelCost=fill.notional*input.modelCostBpsPerTrade/10000;
        charge(entryFee+modelCost);
        positions.set(s.symbol,{candidate,entry:assessment.entry,quantity:fill.quantity,margin:fill.margin,entryFee,modelCost,
          openedAt:at,expiresAt:at+policy.maxHoldingHours*3600000,policy,funding:0,best:assessment.entry,worst:assessment.entry});
        peakMargin=Math.max(peakMargin,[...positions.values()].reduce((n,p)=>n+p.margin,0));
        for(const event of input.funding[s.symbol].events.filter(e=>e.t===at)){
          const price=input.candles[s.symbol][i].open;
          const f=researchFundingCash(event,s.side,fill.quantity,{high:price,low:price},true,costFactor).cash;
          cash+=f;dayLoss+=Math.max(0,-f);positions.get(s.symbol)!.funding+=f;
        }
        a.opened=true;
      }catch(error){a.stages[active]={status:String(error).includes("missing_or_mixed_execution_evidence")?"not_evaluated":"reject",reason:String(error)};}
    }
    for(const [symbol,p] of [...positions]){
      const bar=input.candles[symbol][i],exit=quantExitInBar(p.policy,bar,p.expiresAt);
      for(const event of input.funding[symbol].events.filter(e=>e.t>at&&e.t<at+60000)){
        const cashFlow=researchFundingCash(event,p.candidate.signal.side,p.quantity,bar,
          p.openedAt===at||!!exit,costFactor).cash;
        cash+=cashFlow;dayLoss+=Math.max(0,-cashFlow);p.funding+=cashFlow;
      }
      if(exit)close(symbol,exit.price,at+60000,exit.reason);
      else{
        const long=p.candidate.signal.side==="long";
        p.best=long?Math.max(p.best,bar.high):Math.min(p.best,bar.low);
        p.worst=long?Math.min(p.worst,bar.low):Math.max(p.worst,bar.high);
      }
    }
    const marked=cash+[...positions.entries()].reduce((n,[symbol,p])=>
      n+(p.candidate.signal.side==="long"?1:-1)*(input.candles[symbol][i].close-p.entry)*p.quantity,0);
    peak=Math.max(peak,marked);maxDrawdown=Math.max(maxDrawdown,peak-marked);
    equity.push({at:at+60000,cash,equity:marked,margin:[...positions.values()].reduce((n,p)=>n+p.margin,0),positions:positions.size,dayLoss});
  }
  const settledNet=trades.reduce((n,t)=>n+t.netPnlUsdt,0);
  const pendingCash=[...positions.values()].reduce((n,p)=>n+p.funding-p.entryFee-p.modelCost,0);
  const conservationError=cash-input.initialCashUsdt-settledNet-pendingCash;
  if(!Number.isFinite(conservationError)||Math.abs(conservationError)>1e-7*Math.max(1,Math.abs(cash)))
    throw new Error("portfolio_cash_conservation_failed");
  const funnel=Object.fromEntries(stages.map(stage=>[stage,{
    pass:audits.filter(a=>a.stages[stage].status==="pass").length,
    reject:audits.filter(a=>a.stages[stage].status==="reject").length,
    not_evaluated:audits.filter(a=>a.stages[stage].status==="not_evaluated").length,
  }]));
  return {protocol:"shared_portfolio_replay_v1",dataKind:input.dataKind,source:input.source,window:{from,through},
    inputHash:createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    costFactor,config:c,audits,trades,equity,pending:[...positions.values()].map(p=>({id:p.candidate.id,symbol:p.candidate.signal.symbol,margin:p.margin})),
    funnel,summary:{candidates:ids.size,opened:audits.filter(a=>a.opened).length,settled:trades.length,pending:positions.size,
      endingCash:cash,endingEquity:equity.at(-1)!.equity,maxCloseDrawdownUsdt:maxDrawdown,netSettledUsdt:settledNet,
      cashConservationError:conservationError,peakMarginUsdt:peakMargin},
    fullDownstreamPassed:false,eligibleForPromotion:false,execution:"simulated_only",
    limitations:["frozen_upstream_candidates_not_discovery_replay","account_permission_is_input_not_live_proof",
      "no_ai_order_bridge_or_live_fill_evidence","fixed_exit_not_dynamic_monitors","anchor_ranking_observe_mode",
      "missing_hourly_history_conservatively_grouped","no_external_positions_or_pending_orders",
      "entry_risk_sizing_and_strategy_health_not_replayed","ohlc_and_book_price_proxy_not_mark_or_matching_engine"]};
}

/** Time holdout with independent cash ledgers. Open training positions remain pending, never exported as validation fills. */
export async function replayPortfolioValidation(input:PortfolioReplayInput) {
  const rows=Object.values(input.candles)[0];
  if(!rows||rows.length<3)throw new Error("portfolio_split_requires_three_bars");
  const splitIndex=Math.floor(rows.length*0.6),splitAt=rows[splitIndex].timestamp;
  const segment=(begin:number,end:number)=>{
    const from=rows[begin].timestamp,through=rows[end-1].timestamp+60000;
    const purged:string[]=[];
    const frames=input.frames.filter(frame=>frame.at>=from&&frame.at<through).map(frame=>({...frame,
      candidates:frame.candidates.filter(candidate=>{
        if(candidate.signal.barClose<from){purged.push(candidate.id);return false;}return true;
      })}));
    return {purged,input:{...input,frames,
      candles:Object.fromEntries(Object.entries(input.candles).map(([symbol,bars])=>[symbol,bars.slice(begin,end)])),
      funding:Object.fromEntries(Object.entries(input.funding).map(([symbol,funding])=>[symbol,{
        ...funding,from,through,events:funding.events.filter(event=>event.t<=through&&event.t>=from-(8*3600000+120000)),
      }]))}};
  };
  // Validate the whole tape first as well; invalid rows cannot disappear through segmentation.
  const whole=await replayPortfolio(input);
  const train=segment(0,splitIndex),validation=segment(splitIndex,rows.length);
  return {splitAt,splitFraction:0.6,boundaryPolicy:"reset_cash_and_keep_training_open_positions_pending",
    training:await replayPortfolio(train.input),base:await replayPortfolio(validation.input),
    stress:await replayPortfolio(validation.input,2),
    purged:{training:train.purged,validation:validation.purged},
    wholeWindowDiagnostic:whole,fullDownstreamPassed:false,eligibleForPromotion:false};
}
