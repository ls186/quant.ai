import { createHash } from "node:crypto";
import type {QuantConfig} from '../../quant/strategies';
export const tapeHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export type ChainFrame = {
  quantSelection?:{attemptId:string;text:string;config:QuantConfig;observedAt:number;activeDecisionId:string;validUntil:number};
  at:number; price:number;
  account:{total:string;available:string;unrealisedPnl:string;positionMargin:string;orderMargin:string};
  externalPositions:unknown[]; pendingOrders:unknown[];
  accountTradingAllowed?: boolean;
  candles:Record<string,Array<{t:number;o:number;h:number;l:number;c:number;v:number}>>;
  book:{bids:Array<{p:number;s:number}>;asks:Array<{p:number;s:number}>};
  instrument:{quantoMultiplier:number;orderSizeMin:number;orderSizeMax:number;marketOrderSizeMax:number;lotSize:number;priceTick:number;maxLeverage:number};
  feeRate:number; fundingRate:number; nextFundingTime:number;
  fundingHistory?: Array<{t:number;r:number;rateType:"Regular"|"Special"}>;
  funding?: {from:number;through:number;accountIncludesPayments:true;
    payments:Array<{id:string;contract:string;currency:"USDT";amount:number;timestamp:number}>};
  ai?:{signalId:string;recordedAt:number;contextHash:string;model:string;requestId:string;costUsdt:number;
    action:"open"|"wait";amountUsdt:number;leverage:number};
  exitReview?:{recordedAt:number;contextHash:string;text:string;source:string;proposedPercentage:number;
    model:string;requestId:string;costUsdt:number};
  fillRatio:number;
};
export type FrozenScannerBridgeInput = {
  signalId: string; symbol: string; side: 'long' | 'short'; grade: 'S' | 'A' | 'B' | 'C'; score: number;
  filters: string[]; timestamp: string; triggerPrice?: number; metadata: Record<string, unknown>;
  forwardEvaluation?: Record<string, unknown>; forwardSummary?: string;
};
export type ExecutionChainTape = {
  protocol:1;dataKind:"synthetic_fixture"|"historical_snapshot";source:"binance:testnet"|"okx:testnet";
  symbol:string;side:"long"|"short";signalId:string;
  runtime:Record<string,string|number|boolean>;
  bridgeInput?: FrozenScannerBridgeInput;
  frames:ChainFrame[];
  companions?: ExecutionChainTape[];
  coordinator?: boolean;
  entryRoute?: "candidate" | "direct" | "quant";
  loseOrderResponse?: boolean;
};
export function frameContext(tape:Pick<ExecutionChainTape,"source"|"symbol"|"side"|"signalId"|"bridgeInput">,frame:ChainFrame) {
  const {ai,exitReview,...market}=frame;
  return tapeHash({source:tape.source,symbol:tape.symbol,side:tape.side,signalId:tape.signalId,
    ...(tape.bridgeInput && { bridgeInput: tape.bridgeInput }), market});
}
/** Frozen replies are usable only with their exact as-of input, never joined by nearby time. */
export function validateExecutionChainTape(tape:ExecutionChainTape) {
  if(tape.protocol!==1||!["synthetic_fixture","historical_snapshot"].includes(tape.dataKind)||!["binance:testnet","okx:testnet"].includes(tape.source)||
    !/^[A-Z0-9]+$/.test(tape.symbol)||!["long","short"].includes(tape.side)||!tape.signalId||
    !Array.isArray(tape.frames)||!tape.frames.length||tape.frames.length>1000)throw new Error("invalid_execution_chain_identity");
  if(!tape.runtime||Object.keys(tape.runtime).some(k=>!/^(DYNREDUCE_|DYNAMIC_REDUCE_|MIN_HOLD_MS_DYNAMIC_REDUCE|LOW_EFFICIENCY_EXIT_|POSITION_EXIT_LLM_REVIEW_)/.test(k)))
    throw new Error("unsupported_replay_runtime_setting");
  if(tape.entryRoute && !["candidate","direct","quant"].includes(tape.entryRoute))throw new Error("invalid_entry_route");
  const bridge = tape.bridgeInput;
  if (bridge !== undefined) {
    const at = Date.parse(bridge?.timestamp);
    if (!bridge || tape.entryRoute === 'quant' || bridge.signalId !== tape.signalId || bridge.symbol !== tape.symbol ||
      bridge.side !== tape.side || !['S', 'A', 'B', 'C'].includes(bridge.grade) || !Number.isFinite(bridge.score) ||
      !Array.isArray(bridge.filters) || bridge.filters.some(filter => typeof filter !== 'string' || !filter) ||
      !bridge.metadata || typeof bridge.metadata !== 'object' || Array.isArray(bridge.metadata) ||
      (bridge.triggerPrice !== undefined && (!Number.isFinite(bridge.triggerPrice) || bridge.triggerPrice <= 0)) ||
      (bridge.forwardEvaluation !== undefined && (!bridge.forwardEvaluation || typeof bridge.forwardEvaluation !== 'object' || Array.isArray(bridge.forwardEvaluation))) ||
      (bridge.forwardSummary !== undefined && typeof bridge.forwardSummary !== 'string') ||
      typeof bridge.timestamp !== 'string' || !Number.isFinite(at) || at <= 0 || at > tape.frames[0].at) throw new Error('invalid_frozen_bridge_input');
  }
  if((tape.entryRoute==='quant')!==Boolean(tape.frames[0]?.quantSelection)||tape.frames.slice(1).some(f=>f.quantSelection))throw new Error('quant_selection_route_mismatch');
  const q=tape.frames[0]?.quantSelection;
  if(q&&(!q.attemptId||q.activeDecisionId!==q.attemptId||typeof q.text!=='string'||!q.config||q.config.execution!=='testnet'||q.config.selection!=='ai'||
    !['5m','15m'].includes(q.config.timeframe)||!Number.isSafeInteger(q.observedAt)||q.observedAt>tape.frames[0].at||
    tape.frames[0].at-q.observedAt>=300000||!Number.isSafeInteger(q.validUntil)||q.validUntil<=tape.frames[0].at))throw new Error('invalid_quant_selection_receipt');
  if(tape.loseOrderResponse && (tape.dataKind!=="synthetic_fixture"||tape.entryRoute!=="direct"))
    throw new Error("response_loss_fixture_only");
  for(const [index,f] of tape.frames.entries()){
    if(tape.source==="okx:testnet"&&typeof f.accountTradingAllowed!=="boolean")
      throw new Error("missing_okx_account_instrument_evidence");
    if(f.funding){
      const cash=f.funding;
      if(!Number.isSafeInteger(cash.from)||cash.from<=0||cash.from>f.at||cash.through!==f.at||
        cash.accountIncludesPayments!==true||!Array.isArray(cash.payments)||
        new Set(cash.payments.map(p=>p.id)).size!==cash.payments.length||
        cash.payments.some(p=>!p.id||!(/^[A-Z0-9]+_USDT$/).test(p.contract)||p.currency!=="USDT"||
          !Number.isFinite(p.amount)||!Number.isSafeInteger(p.timestamp)||p.timestamp<cash.from||p.timestamp>cash.through))
        throw new Error("invalid_funding_payment_window");
    }
    if(index>0&&Boolean(f.funding)!==Boolean(tape.frames[0].funding))throw new Error("incomplete_funding_timeline");
    if(f.fundingHistory && (!Array.isArray(f.fundingHistory)||f.fundingHistory.some(p=>
      !Number.isSafeInteger(p.t)||p.t<=0||p.t>f.at||!Number.isFinite(p.r)||!["Regular","Special"].includes(p.rateType))))
      throw new Error("invalid_settled_funding_history");
    if(tape.coordinator && !f.fundingHistory)throw new Error("coordinator_funding_history_required");
    if(!Number.isSafeInteger(f.at)||f.at<=0||(index>0&&f.at<=tape.frames[index-1].at)||
      !Number.isFinite(f.price)||f.price<=0||!Number.isFinite(f.fillRatio)||f.fillRatio<0||f.fillRatio>1||
      !Number.isFinite(f.feeRate)||f.feeRate<0||!Number.isFinite(f.fundingRate)||!Number.isSafeInteger(f.nextFundingTime)||
      !Array.isArray(f.externalPositions)||!Array.isArray(f.pendingOrders)||
      !f.book?.bids.length||!f.book?.asks.length||!f.instrument||!f.account)
      throw new Error("incomplete_execution_frame");
    for(const field of ["total","available","unrealisedPnl","positionMargin","orderMargin"] as const)
      if(f.account[field]===""||!Number.isFinite(Number(f.account[field])))throw new Error("invalid_account_snapshot");
    if(["quantoMultiplier","orderSizeMin","orderSizeMax","marketOrderSizeMax","lotSize","priceTick","maxLeverage"]
      .some(k=>!Number.isFinite(f.instrument[k as keyof ChainFrame["instrument"]])||f.instrument[k as keyof ChainFrame["instrument"]]<=0))
      throw new Error("invalid_instrument_snapshot");
    if([...f.book.bids,...f.book.asks].some(l=>![l.p,l.s].every(n=>Number.isFinite(n)&&n>0)))throw new Error("invalid_book_snapshot");
    if(f.book.bids[0].p>=f.book.asks[0].p||
      f.book.bids.some((l,i)=>i>0&&l.p>=f.book.bids[i-1].p)||
      f.book.asks.some((l,i)=>i>0&&l.p<=f.book.asks[i-1].p))throw new Error("crossed_or_unsorted_book");
    if(!f.candles||["5m","15m","1h","4h","1d"].some(k=>!f.candles[k]?.length))
      throw new Error("missing_chain_candle_window");
    for(const [interval,bars] of Object.entries(f.candles)){
      const match=/^(\d+)(m|h|d)$/.exec(interval);
      if(!match||!bars.length)throw new Error("invalid_candle_interval");
      const seconds=Number(match[1])*({m:60,h:3600,d:86400}[match[2]]!);
      for(const [i,b] of bars.entries())if(!Object.values(b).every(Number.isFinite)||b.t*1000+seconds*1000>f.at||
        b.t%seconds!==0||(i>0&&b.t-bars[i-1].t!==seconds)||b.l<=0||b.v<0||
        b.h<Math.max(b.o,b.c)||b.l>Math.min(b.o,b.c))throw new Error("unclosed_or_invalid_chain_candles");
    }
    for(const decision of [f.ai,f.exitReview])if(decision&&
      (decision.recordedAt!==f.at||decision.contextHash!==frameContext(tape,f)))throw new Error("ai_receipt_context_mismatch");
    if(f.ai&&(!f.ai.model||!f.ai.requestId||f.ai.signalId!==tape.signalId||!["open","wait"].includes(f.ai.action)||
      !Number.isFinite(f.ai.costUsdt)||f.ai.costUsdt<0||!Number.isFinite(f.ai.amountUsdt)||f.ai.amountUsdt<=0||
      !Number.isInteger(f.ai.leverage)||f.ai.leverage<1))throw new Error("invalid_ai_receipt");
    if(f.exitReview&&(!f.exitReview.model||!f.exitReview.requestId||!f.exitReview.source||
      !Number.isFinite(f.exitReview.costUsdt)||f.exitReview.costUsdt<0||
      !Number.isFinite(f.exitReview.proposedPercentage)||f.exitReview.proposedPercentage<=0||
      f.exitReview.proposedPercentage>100||typeof f.exitReview.text!=="string"))throw new Error("invalid_exit_ai_receipt");
  }
  if(tape.frames.filter(f=>f.ai).length!==1||!tape.frames[0].ai)throw new Error("one_initial_ai_receipt_required");
  if(tape.companions){
    if(!Array.isArray(tape.companions)||tape.companions.length>7)throw new Error("invalid_companions");
    const symbols=new Set([tape.symbol]), signals=new Set([tape.signalId]);
    for(const peer of tape.companions){
      if(peer.companions||symbols.has(peer.symbol)||signals.has(peer.signalId))throw new Error("duplicate_chain_identity");
      validateExecutionChainTape(peer);symbols.add(peer.symbol);signals.add(peer.signalId);
      if(peer.source!==tape.source||peer.dataKind!==tape.dataKind||tapeHash(peer.runtime)!==tapeHash(tape.runtime)||
        peer.frames.length!==tape.frames.length||peer.frames.some((f,i)=>f.at!==tape.frames[i].at||
          tapeHash([f.account,f.externalPositions,f.pendingOrders,f.funding])!==tapeHash([
            tape.frames[i].account,tape.frames[i].externalPositions,tape.frames[i].pendingOrders,tape.frames[i].funding])))
        throw new Error("inconsistent_shared_account_timeline");
    }
  }
  return tape;
}
