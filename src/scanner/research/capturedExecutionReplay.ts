import {verifyCapturedPair,verifyCapturedRecord} from "../../services/executionSnapshotCapture";
import {frameContext,tapeHash,validateExecutionChainTape,type ChainFrame,type ExecutionChainTape} from "./executionChainTape";
import {stripCapturedTarget,type BaselineHistory} from "./capturedAccountBaseline";
import {validateQuantConfig,DEFAULT_QUANT_CONFIG} from '../../quant/strategies';

type RecordEnvelope={payload:any;sha256:string};
/** Supplements are operator-supplied source records, bound to both original files; never defaults. */
export type CapturedReplayBundle={
  protocol:"captured_execution_bundle_v1";symbol:string;side:"long"|"short";signalId:string;
  runtime:ExecutionChainTape["runtime"];coordinator:boolean;entryRoute:"candidate"|"direct"|"quant";
  captures:Array<{input:RecordEnvelope;output:RecordEnvelope;supplement:RecordEnvelope}>;
};
const finite=(value:unknown,name:string)=>{
  if(value===null||value===undefined||value===""||typeof value==="boolean"||!Number.isFinite(Number(value)))
    throw new Error(`missing_capture_field:${name}`);
  return Number(value);
};
/** Pure deterministic projection. Full frames require cost/funding/availability evidence absent in old logs. */
export function convertCapturedExecution(bundle:CapturedReplayBundle) {
  if(bundle.protocol!=="captured_execution_bundle_v1"||!Array.isArray(bundle.captures)||!bundle.captures.length||
    bundle.captures.length>1000) throw new Error("invalid_capture_bundle");
  const ids=new Set<string>();
  const baselineHistory:BaselineHistory={fills:new Map()};
  const baselineAdjustments:unknown[]=[];
  let environment="",version="";
  const provenance:Array<{id:string;inputHash:string;outputHash:string;supplementHash:string;promptHash:string;bookReadProvenance:unknown}>=[];
  const tape:ExecutionChainTape={protocol:1,dataKind:"historical_snapshot",source:"okx:testnet",symbol:bundle.symbol,
    side:bundle.side,signalId:bundle.signalId,runtime:bundle.runtime,coordinator:bundle.coordinator,
    entryRoute:bundle.entryRoute,frames:[]};
  for(const [index,capture] of bundle.captures.entries()) {
    if(verifyCapturedPair(capture.input,capture.output).status!=="observed") throw new Error("incomplete_captured_pair");
    const input=capture.input.payload,output=capture.output.payload,s=verifyCapturedRecord(capture.supplement) as any;
    if(ids.has(input.id)||!input.sourceVersion||!["okx","binance"].includes(input.environment.exchange)||
      input.environment.network!=="testnet"||!input.environment.account||input.environment.account==="unconfigured"||
      input.environment.id!==`${input.environment.exchange}:testnet:${input.environment.account}`)
      throw new Error("invalid_capture_environment_or_duplicate");
    ids.add(input.id);
    if(index===0) {environment=input.environment.id;version=input.sourceVersion;tape.source=`${input.environment.exchange}:testnet` as ExecutionChainTape["source"];}
    if(input.environment.id!==environment||input.sourceVersion!==version) throw new Error("mixed_capture_account_or_version");
    if(s.protocol!=="captured_replay_supplement_v1"||s.inputHash!==capture.input.sha256||s.outputHash!==capture.output.sha256||
      s.environment!==environment||s.at!==output.completedAt||s.priceSource!=="book_mid"||
      !["no_replayed_symbol_exposure","strip_proven_target_lifecycle"].includes(s.accountBaseline)||!s.sourceReference?.trim()||
      !Number.isSafeInteger(s.maxAgeMs)||s.maxAgeMs<0||s.maxAgeMs>60000||
      !s.billing||!output.providerRequestId||s.billing.requestId!==output.providerRequestId||
      !s.billing.sourceReference?.trim()||typeof s.billing.costUsdt!=="number"||!Number.isFinite(s.billing.costUsdt)||s.billing.costUsdt<0)
      throw new Error("missing_or_unbound_replay_supplement");
    const at=output.completedAt;
    if(!Number.isSafeInteger(input.startedAt)||input.startedAt>input.completedAt||at-input.startedAt>s.maxAgeMs)
      throw new Error("capture_timeline_stale");
    const read=(name:string)=>{
      const matches=input.observations.filter((r:any)=>r.name===name);
      const r=matches[0];
      if(matches.length!==1||r.status!=="ok"||!Number.isSafeInteger(r.startedAt)||!Number.isSafeInteger(r.completedAt)||
        r.startedAt<input.startedAt||r.completedAt<r.startedAt||r.completedAt>input.completedAt||at-r.startedAt>s.maxAgeMs)
        throw new Error(`missing_or_stale_capture_observation:${name}`);
      return r.value;
    };
    if(!input.capturedSymbols?.includes(bundle.symbol)||!input.input.symbols?.includes(bundle.symbol)) throw new Error("capture_symbol_missing");
    const accountRaw=read("account"),pendingOrders=read("pendingOrders");
    let externalPositions=read("positions");
    if(!Array.isArray(externalPositions)||!Array.isArray(pendingOrders)||
      externalPositions.some((p:any)=>typeof p.contract!=="string"||
        (finite(p.size,"external_position_size")!==0&&p.contract===`${bundle.symbol}_USDT`&&s.accountBaseline==="no_replayed_symbol_exposure"))||
      pendingOrders.some((p:any)=>typeof p.contract!=="string"||p.contract===`${bundle.symbol}_USDT`))
      throw new Error("capture_account_contains_replayed_symbol_or_unknown_exposure");
    let account={} as ChainFrame["account"];
    for(const key of ["total","available","unrealisedPnl","positionMargin","orderMargin"] as const)
      account[key]=String(finite(accountRaw?.[key],key));
    const rawBook=read(`${bundle.symbol}:book`);
    if(!Array.isArray(rawBook?.bids)||!Array.isArray(rawBook?.asks)) throw new Error("missing_capture_book");
    const bookTime=finite(rawBook.exchangeTimestamp,"book.exchangeTimestamp");
    if(!Number.isSafeInteger(bookTime)||bookTime<=0||bookTime>input.completedAt||at-bookTime>s.maxAgeMs)
      throw new Error("stale_capture_exchange_book");
    const book={bids:rawBook.bids.map((l:any)=>({p:finite(l.p,"bid.price"),s:finite(l.s,"bid.size")})),
      asks:rawBook.asks.map((l:any)=>({p:finite(l.p,"ask.price"),s:finite(l.s,"ask.size")}))};
    if(!book.bids.length||!book.asks.length) throw new Error("empty_capture_book");
    const instrumentRaw=read(`${bundle.symbol}:instrument`),instrument={} as ChainFrame["instrument"];
    for(const key of ["quantoMultiplier","orderSizeMin","orderSizeMax","marketOrderSizeMax","lotSize","priceTick","maxLeverage"] as const)
      instrument[key]=finite(instrumentRaw?.[key],key);
    if(s.accountBaseline==="strip_proven_target_lifecycle") {
      if(index===0||s.targetBaseline?.signalId!==bundle.signalId) throw new Error("baseline_requires_clean_replay_start_and_signal");
      const earliestRead=Math.min(...input.observations.filter((r:any)=>["account","positions"].includes(r.name)).map((r:any)=>r.startedAt));
      if(Array.isArray(s.targetBaseline.fills)&&s.targetBaseline.fills.some((f:any)=>f.timestamp>=earliestRead))
        throw new Error("baseline_execution_during_capture");
      const stripped=stripCapturedTarget({proof:s.targetBaseline,account,positions:externalPositions,symbol:bundle.symbol,side:bundle.side,
        environment,from:bundle.captures[0].output.payload.completedAt,through:input.completedAt,
        multiplier:instrument.quantoMultiplier,history:baselineHistory});
      account=stripped.account;externalPositions=stripped.positions;
      baselineAdjustments.push({captureId:input.id,...stripped.audit});
    } else if(baselineHistory.positionUid) throw new Error("baseline_history_missing");
    const candles:ChainFrame["candles"]={};
    for(const interval of ["5m","15m","1h","4h","1d"]) {
      const raw=read(`${bundle.symbol}:candles:${interval}`);
      const seconds=Number(interval.slice(0,-1))*({m:60,h:3600,d:86400}[interval.at(-1)! as "m"|"h"|"d"]);
      if(!Array.isArray(raw)) throw new Error("invalid_captured_candles");
      const bars=raw.map((b:any)=>({t:finite(b.t,"t"),o:finite(b.o,"o"),h:finite(b.h,"h"),l:finite(b.l,"l"),c:finite(b.c,"c"),v:finite(b.v,"v")}));
      // Close eligibility is based on when the input was captured, not when the model finished.
      candles[interval]=bars.filter(b=>(b.t+seconds)*1000<=input.completedAt).sort((a,b)=>a.t-b.t);
    }
    const fees=read(`${bundle.symbol}:fees`);
    const fundingRaw=read(`${bundle.symbol}:funding`);
    // Funding times/history and bills require their own fully specified supplement.
    if(!s.funding||!Array.isArray(s.fundingHistory)||typeof s.fundingRate!=="number"||
      !Number.isSafeInteger(s.nextFundingTime)||typeof s.accountTradingAllowed!=="boolean"||
      typeof s.fillRatio!=="number"||!Array.isArray(s.conditionalOrders)||s.conditionalOrders.length||
      s.fundingRate!==finite(fundingRaw?.r,"fundingRate")) throw new Error("missing_capture_funding_or_execution_evidence");
    const frame:ChainFrame={at,price:(book.bids[0].p+book.asks[0].p)/2,account,externalPositions,pendingOrders,
      book,instrument,candles,feeRate:finite(fees?.taker,"taker"),fundingRate:s.fundingRate,nextFundingTime:s.nextFundingTime,
      funding:s.funding,fundingHistory:s.fundingHistory,accountTradingAllowed:s.accountTradingAllowed,fillRatio:s.fillRatio};
    if(typeof output.text!=="string"||typeof input.input.prompt!=="string"||!input.input.model) throw new Error("missing_capture_ai");
    if(index===0&&bundle.entryRoute==='quant') {
      const q=input.input.quantSelection,adoption=s.quantAdoption;
      if(input.input.route!=='quant_selector'||!q||input.input.correlationId!==q.attemptId||
        !adoption||adoption.activeDecisionId!==q.attemptId||adoption.environment!==environment||
        !adoption.sourceReference?.trim()||adoption.candidateId!==bundle.signalId||!Number.isSafeInteger(adoption.validUntil)||adoption.validUntil<=at||
        !q.config||Object.keys(DEFAULT_QUANT_CONFIG).some(k=>!Object.hasOwn(q.config,k)))throw new Error('missing_quant_capture_adoption');
      const config=validateQuantConfig(q.config);
      if(tapeHash(config)!==tapeHash(q.config)||config.execution!=='testnet'||config.selection!=='ai'||!['5m','15m'].includes(config.timeframe))throw new Error('unsupported_quant_capture_config');
      frame.quantSelection={attemptId:q.attemptId,text:output.text,config,observedAt:q.observedAt,
        activeDecisionId:adoption.activeDecisionId,validUntil:adoption.validUntil};
      // This is a selector receipt, never an AI open authorization. The worker reruns native rules.
      frame.ai={signalId:bundle.signalId,recordedAt:at,contextHash:'',model:input.input.model,requestId:output.providerRequestId,
        costUsdt:s.billing.costUsdt,action:'wait',amountUsdt:config.marginUsdt,leverage:config.leverage};
      frame.ai.contextHash=frameContext(tape,frame);
    } else if(index===0) {
      if(input.input.route!=="scanner_auto"||input.input.correlationId!==bundle.signalId) throw new Error("capture_entry_identity");
      if (input.input.bridgeInput !== undefined) {
        const bridge = input.input.bridgeInput;
        if (!bridge || Date.parse(bridge.timestamp) > input.startedAt) throw new Error("capture_bridge_signal_after_input");
        tape.bridgeInput = bridge;
      }
      const decision=JSON.parse(output.text);
      if(!["enter_long","enter_short","ignore","monitor"].includes(decision.action)||
        decision.action.startsWith("enter_")&&decision.action!==`enter_${bundle.side}`||
        !s.approvedEntry||s.approvedEntry.signalId!==bundle.signalId||!s.approvedEntry.sourceReference?.trim())
        throw new Error("missing_approved_capture_entry");
      frame.ai={signalId:bundle.signalId,recordedAt:at,contextHash:"",model:input.input.model,
        requestId:output.providerRequestId,costUsdt:s.billing.costUsdt,action:decision.action.startsWith("enter_")?"open":"wait",
        amountUsdt:s.approvedEntry.amountUsdt,leverage:s.approvedEntry.leverage};
      frame.ai.contextHash=frameContext(tape,frame);
    } else {
      if(input.input.route!=="position_exit_review") throw new Error("unsupported_later_capture_route");
      const marker="输入: ",offset=input.input.prompt.lastIndexOf(marker);
      if(offset<0) throw new Error("missing_exit_review_prompt_context");
      const request=JSON.parse(input.input.prompt.slice(offset+marker.length));
      if(request.symbol!==bundle.symbol||request.side!==bundle.side||request.positionUid!==input.input.correlationId||
        !request.positionUid||baselineHistory.positionUid&&request.positionUid!==baselineHistory.positionUid) throw new Error("capture_exit_identity");
      frame.exitReview={recordedAt:at,contextHash:"",model:input.input.model,requestId:output.providerRequestId,
        costUsdt:s.billing.costUsdt,text:output.text,source:request.source,proposedPercentage:request.proposedPercentage};
      frame.exitReview.contextHash=frameContext(tape,frame);
    }
    tape.frames.push(frame);
    provenance.push({id:input.id,inputHash:capture.input.sha256,outputHash:capture.output.sha256,
      supplementHash:capture.supplement.sha256,promptHash:tapeHash(input.input.prompt),
      bookReadProvenance:input.observations.find((o:any)=>o.name===`${bundle.symbol}:book`)?.provenance??{status:'unknown_legacy_capture'}});
  }
  validateExecutionChainTape(tape);
  return {tape,provenance,baselineAdjustments,sourceVersion:version,environment,verifiedAuthenticity:false,
    bridgeInputSource: tape.bridgeInput ? "captured_signal" : "legacy_placeholder",
    limitations:["supplement_source_is_operator_attestation","book_mid_and_fill_ratio_are_explicit_replay_assumptions",
      "normalized_context_hash_is_replay_binding_not_original_model_context","clean_start_then_proven_target_lifecycle_only",
      "funding_retained_as_observed_account_cash_not_counterfactual_position_income"]};
}
