import type {StrategyDiagnostic} from './strategies';

type Selector = {strategies:readonly string[];direction:string};
type Check = {
  strategy:'trend_pullback';side:'long'|'short';costStatus:'passed'|'blocked';
  selected:boolean|null;baselineEligible:boolean|null;
  status:'would_pass'|'would_block'|'unavailable';
};

/** Counterfactual evidence only. Identity, closed bar and config lineage belong to the parent evaluation event. */
export function observeTrendSlope(evaluation:{features:Record<string,unknown>;diagnostics:readonly StrategyDiagnostic[]},selector?:Selector) {
  const raw=evaluation.features.hourlySma20ChangePct;
  const slopePct=typeof raw==='number'&&Number.isFinite(raw)?raw:null;
  const checks:Check[]=[];
  for(const diagnostic of evaluation.diagnostics) {
    if(!diagnostic.enabled||diagnostic.strategy!=='trend_pullback')continue;
    for(const check of diagnostic.checks) {
      // An entry-cost check exists only after the original structural predicates passed.
      if(!check.entryCost)continue;
      const selected=selector===undefined?true:
        !['both','long','short'].includes(selector.direction)?null:
          selector.strategies.includes(diagnostic.strategy)&&(selector.direction==='both'||selector.direction===check.side);
      checks.push({strategy:'trend_pullback',side:check.side,costStatus:check.entryCost.status,selected,
        baselineEligible:check.entryCost.status==='blocked'?false:selected,
        status:slopePct===null?'unavailable':(check.side==='long'?slopePct>0:slopePct<0)?'would_pass':'would_block'});
    }
  }
  return {protocol:1 as const,ruleVersion:'hourly_sma20_direction_v1' as const,mode:'observe' as const,action:'none' as const,
    feature:'hourlySma20ChangePct' as const,threshold:0,slopePct,checks};
}
