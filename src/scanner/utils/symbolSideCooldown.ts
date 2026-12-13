import {getRuntimeNumber,getRuntimeString} from '../../utils/runtimeConfig';
export type CooldownCandidate = {id:string;symbol:string;side:'long'|'short';score:number;grade:string};
export const symbolSideCooldownPolicy={mode:'shadow',cooldownMs:600000,minScoreDelta:20,unifiedHqMaxPerMinute:3};
export async function refreshSymbolSideCooldownPolicy() {
  const [mode,ms,delta,hqMax]=await Promise.all([
    getRuntimeString('SCANNER_COOLDOWN_MODE',process.env.SCANNER_COOLDOWN_MODE || 'shadow'),
    getRuntimeNumber('SCANNER_SYMBOL_SIDE_COOLDOWN_MS',Number(process.env.SCANNER_SYMBOL_SIDE_COOLDOWN_MS)||600000),
    getRuntimeNumber('SCANNER_DEDUP_MIN_SCORE_DELTA',20),
    getRuntimeNumber('SCANNER_UNIFIED_HQ_MAX_PER_MINUTE',Number(process.env.SCANNER_UNIFIED_HQ_MAX_PER_MINUTE)||3),
  ]);
  Object.assign(symbolSideCooldownPolicy,{mode:['legacy','shadow','unified'].includes(mode)?mode:'legacy',
    cooldownMs:Math.max(1000,Math.min(86400000,ms)),minScoreDelta:Math.max(1,delta),
    unifiedHqMaxPerMinute:Math.max(1,Math.min(10,Math.floor(hqMax)||3))});
  return symbolSideCooldownPolicy;
}
type Entry = CooldownCandidate & {at:number};
const grades:Record<string,number>={C:0,B:1,A:2,S:3};
const keyOf=(candidate:CooldownCandidate)=>`${candidate.symbol.toUpperCase().replace(/[-_]?USDT$/,'')}|${candidate.side}`;
/** Independent counterfactual state: rejected candidates never extend the window. */
export class SymbolSideCooldown {
  private entries=new Map<string,Entry>();
  assess(candidate:CooldownCandidate, now=Date.now(), cooldownMs=600000, minScoreDelta=20, commit=true) {
    for(const [key,value] of this.entries) if(now-value.at>=cooldownMs) this.entries.delete(key);
    const first=this.entries.get(keyOf(candidate));
    const eligible=!first || first.id===candidate.id || candidate.score-first.score>=minScoreDelta || grades[candidate.grade]>grades[first.grade];
    const result={eligible,firstSignalId:first?.id,firstAt:first?.at,firstScore:first?.score,
      reason:!first?'expired_or_first':first.id===candidate.id?'same_signal':eligible?'quality_improved':'cooldown'};
    if(commit && eligible) this.commit(candidate,now);
    return result;
  }
  /** Starts the window for a candidate that was actually emitted. */
  commit(candidate:CooldownCandidate, now=Date.now()) {
    if(this.entries.get(keyOf(candidate))?.id!==candidate.id) this.entries.set(keyOf(candidate),{...candidate,at:now});
  }
  clear(){this.entries.clear();}
}
export const shadowSymbolSideCooldown=new SymbolSideCooldown();
