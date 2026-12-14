import {bridgeEvidence, signalBatch, rankSignalBatch, type BridgeEvidence} from "../scanner/portfolioSignals";
import {buildPortfolioSnapshot, type Market} from "./snapshot";
import {portfolioPrompt, adjudicate} from "./planner";
import type {Policy} from "./policy";
import {freezeForwardOutcome, settleForwardOutcome, type ForwardOutcomeCandle} from "../scanner/utils/forwardOutcomeProtocol";

export type Sample = {
    signal: BridgeEvidence;
    reason: string;
    regime?: string;
    sourceId: number;
};
export const trialHorizons = [15,30,60] as const;
const quality = new Set(["forward_risk_reward_low","forward_win_probability_low",
    "forward_uncertainty_high","below_bridge_min_grade","below_llm_min_grade","llm_not_high_value"]);

// Consume immutable observations from the scanner. Unknown sides, conflicts, hard risk
// blocks, accepted signals and ambiguous in-flight reviews must never start a second call.
export function studySample(row: Record<string,unknown>): Sample | null {
    if (row.exchange !== "binance" || row.network !== "testnet" || row.market !== "linear_perpetual" ||
        !Number.isSafeInteger(row.id) || !["S","A","B"].includes(String(row.grade))) return null;
    const reason = String(row.reason);
    const gradeOnly = reason === "below_aggregator_min_grade" && row.grade === "B";
    if (!gradeOnly && !quality.has(reason)) return null;
    const signal = bridgeEvidence.safeParse({
        symbol:String(row.symbol).replace(/_USDT$/,""), signalId:String(row.signal_id || "sample-"+row.id),
        timestamp:row.at, side:row.side, originalGrade:row.grade, grade:row.grade, score:row.score,
        filters:row.filters ?? [], triggerPrice:row.price, readOnly:true,
        winProbability:row.win ?? undefined, riskReward:row.rr ?? undefined, uncertainty:row.uncertainty ?? undefined,
    });
    if (!signal.success) return null;
    return {signal:signal.data,sourceId:Number(row.id),reason,
        regime:typeof row.regime==="string" && /^[a-z_]{1,48}$/.test(row.regime) ? row.regime : undefined};
}

export function trialBatch(samples: Sample[], now:number) {
    return rankSignalBatch(samples.filter(({signal:s})=>s.readOnly && ["S","A"].includes(s.grade)),
        sample=>sample.signal,now);
}

// Normalize the comparison to a flat reference account. There is deliberately no
// execution dependency, dispatch lease, live reservation or write to decision history.
export async function reviewTrial(input:{
    samples:Sample[]; policy:Policy; equity:number; allowed:string[]; markets:Market[];
    now:()=>number; complete:(prompt:string,expires:number)=>Promise<{text:string;model:string;finishReason?:string}>;
}) {
    const {samples,policy,equity,allowed,markets,now}=input;
    const signals = samples.map(s=>s.signal);
    const asOf=now();
    if (!Number.isFinite(equity) || equity<=0 || !signals.length ||
        trialBatch(samples,asOf).length!==signals.length || signals.some(s=>!allowed.includes(s.symbol)))
        throw Error("trial_scope");
    const batch=signalBatch.parse({signals,closedAt:Math.min(...signals.map(s=>s.timestamp))});
    const snapshot=await buildPortfolioSnapshot({
        environment:"testnet-study", epoch:"study",cycle:"study-"+batch.closedAt,asOf,
        policy:{...policy,mode:"shadow"},allowed,markets,signalBatch:batch,holdings:[],orders:[],blocks:[],
        events:samples.map(s=>[s.signal.symbol,s.reason,s.regime].filter(Boolean).join(" ")),
        account:{basis:"flat_reference",asOf,equity,wallet:equity,available:equity,dailyLoss:0,
            remainingLoss:null,blocked:false,warn:false,maxPositions:1,aiSlots:1,aiLeverage:policy.leverage,
            held:0,reserved:0,aiHeld:0,aiReserved:0}
    });
    const excluded=snapshot.excluded.filter(e=>signals.some(s=>s.symbol===e.symbol));
    if (snapshot.blocks.length || !snapshot.candidates.length)
        return {excluded,blocks:snapshot.blocks,model:null,choices:[]};
    const response=await input.complete(portfolioPrompt(snapshot),snapshot.expiresAt);
    if(response.finishReason!=="stop") throw Error("study_incomplete");
    const {plan}=adjudicate(snapshot,JSON.parse(response.text),now());
    return {excluded,blocks:[],model:response.model,choices:plan.choices.map(c=>{
        const candidate=snapshot.candidates.find(q=>q.id===c.candidateId)!;
        return {signalId:candidate.signalId,symbol:candidate.quote.symbol,side:candidate.quote.side,
            action:c.action,reason:c.reasonCode,quote:candidate.quote.entry,range:candidate.range};
    })};
}

export function studyProtocol(sample:Sample,horizonMinutes:typeof trialHorizons[number]){
    const s=sample.signal;
    return freezeForwardOutcome({symbol:s.symbol+"_USDT",direction:s.side,observedAt:s.timestamp,
        source:{exchange:"binance",environment:"testnet",market:"linear_perpetual"},entryPrice:s.triggerPrice,horizonMinutes});
}
export function studyOutcome(sample:Sample,horizon:typeof trialHorizons[number],candles:ForwardOutcomeCandle[],now:number,costBps:number){
    const p=studyProtocol(sample,horizon);
    const result=settleForwardOutcome(p,{source:p.source,symbol:p.symbol,candles,now});
    if(result.status!=="resolved") return null;
    return {grossPct:result.directionReturnPct,netPct:result.directionReturnPct-costBps/100,
        adversePct:result.fullBarsMaePct,favorablePct:result.fullBarsMfePct};
}
