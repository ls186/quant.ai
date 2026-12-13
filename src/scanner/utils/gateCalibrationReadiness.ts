export type CalibrationOutcome={signalId:string|null;gateId?:string;side:string;score:number|null;at:number;returnPct:number;rules:Record<string,any>};
type BacktestEvidence={legacy:{trades:number;expectancyBps:number;maxDrawdownUsdt:number};atr:{trades:number;expectancyBps:number;maxDrawdownUsdt:number}};
const mean=(rows:CalibrationOutcome[])=>rows.reduce((sum,r)=>sum+r.returnPct,0)/rows.length;
const hit=(rows:CalibrationOutcome[])=>rows.filter(r=>r.returnPct>0).length/rows.length;
function contemporaneous(cohort:CalibrationOutcome[],baseline:CalibrationOutcome[]) {
  if(!cohort.length)return [];
  const from=Math.min(...cohort.map(r=>r.at)),through=Math.max(...cohort.map(r=>r.at));
  return baseline.filter(r=>r.at>=from&&r.at<=through);
}
/** This produces review evidence only. It never writes runtime configuration. */
export function gateCalibrationReadiness(rows:CalibrationOutcome[],backtest?:BacktestEvidence,regimeObservedAt:number[]=[]) {
  const assess=(rule:string,cohort:CalibrationOutcome[],comparison:CalibrationOutcome[],passes:boolean,detail:unknown)=>{
    const times=cohort.map(r=>r.at),days=times.length?(Math.max(...times)-Math.min(...times))/86400000:0;
    return {rule,resolved:cohort.length,observedDays:days,comparisonSamples:comparison.length,
      eligibleForReview:cohort.length>=100&&days>=7&&comparison.length>0&&passes,
      reason:cohort.length<100?'resolved 样本不足 100':days<7?'已结算样本跨度不足 7 天':!comparison.length?'缺少可比基准':!passes?'收益/命中率/回撤门槛未通过':'可人工逐项审查，切换后观察 3 天',detail};
  };
  // Only candidates that would also clear the current grade gate are comparable with emitted signals.
  const direction=rows.filter(r=>r.rules.directionV2?.eligible && r.rules.directionV2?.legacyEligible===false && r.rules.directionV2?.gradeEligible===true);
  const control=contemporaneous(direction,rows.filter(r=>r.rules.directionV2?.legacyEligible===true && r.gateId==='signal_emit'));
  const b=rows.filter(r=>r.rules.gradeB && r.score!==null&&r.score>=70&&r.score<80);
  const a=contemporaneous(b,rows.filter(r=>r.rules.gradeB && r.score!==null&&r.score>=80));
  const cooldown=rows.filter(r=>r.rules.unifiedCooldown?.eligible && r.rules.unifiedCooldown?.reason==='quality_improved' && r.rules.unifiedCooldown?.legacyEligible===false);
  const paired=cooldown.flatMap(r=>{
    const first=rows.find(x=>x.signalId && x.signalId===r.rules.unifiedCooldown.firstSignalId && x.side===r.side);
    return first?[{later:r,first}]:[];
  });
  // Regime comparisons are judged by paired backtests; live evaluations only prove observation coverage.
  const observed = regimeObservedAt.filter(Number.isFinite);
  // Evaluation timestamps have no settled outcome. Never manufacture resolved samples from them.
  const atr: CalibrationOutcome[] = [];
  const bt=backtest;
  return [
    assess('directionV2',direction,control,mean(direction)-0.17>=mean(control)&&hit(direction)>=hit(control)-0.05,
      {newNetReturnPct:direction.length?mean(direction)-0.17:null,controlReturnPct:control.length?mean(control):null}),
    assess('gradeB',b,a,mean(b)>=0.7*mean(a)&&mean(b)-0.17>=0,
      {bMean:b.length?mean(b):null,aMean:a.length?mean(a):null}),
    assess('unifiedCooldown',paired.map(p=>p.later),paired.map(p=>p.first),mean(paired.map(p=>p.later))>=mean(paired.map(p=>p.first)),
      {unpaired:cooldown.length-paired.length}),
    assess('regimeAtr',atr,bt?atr:[],!!bt&&bt.atr.trades>bt.legacy.trades&&bt.atr.expectancyBps>=bt.legacy.expectancyBps&&bt.atr.maxDrawdownUsdt<=bt.legacy.maxDrawdownUsdt*1.2,
      {backtest:bt??null,observations:observed.length,observationDays:observed.length?(Math.max(...observed)-Math.min(...observed))/86400000:0,
        reason:'quant_events 对照仅证明观察覆盖；尚缺关联到已结算结果的 regime 样本，不允许切换'}),
  ];
}
