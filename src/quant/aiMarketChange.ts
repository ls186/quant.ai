const FIELDS=['entry','atrPct','hourlySeparationPct','rangePct','volumeRatio'] as const;
type Feature = typeof FIELDS[number];
export type AiMarketObservation={version:1;symbol:string;source:string;timeframe:'1m'|'5m'|'15m';observedAt:number;
  regime:'range'|'trend_up'|'trend_down';features:Record<Feature,number>;attemptId?:string};

/** Small observation of existing closed-candle features; no trigger threshold or execution authority. */
export function captureAiMarketObservation(value: unknown): AiMarketObservation | undefined {
  if(!value||typeof value!=='object')return;
  const x=value as any;
  if(x.version!==undefined&&x.version!==1)return;
  if(typeof x.symbol!=='string'||!/^[A-Z0-9]+$/.test(x.symbol)||typeof x.source!=='string'||!/^(binance|okx|gate):(live|testnet)$/.test(x.source)
    ||!['1m','5m','15m'].includes(x.timeframe)||!Number.isSafeInteger(x.observedAt)||x.observedAt<=0
    ||!['range','trend_up','trend_down'].includes(x.regime)||!x.features
    ||FIELDS.some(field=>typeof x.features[field]!=='number'||!Number.isFinite(x.features[field]))
    ||x.features.entry<=0||x.features.atrPct<0||x.features.rangePct<0||x.features.volumeRatio<0)return;
  if(x.attemptId!==undefined&&(typeof x.attemptId!=='string'||!x.attemptId))return;
  return {version:1,symbol:x.symbol,source:x.source,timeframe:x.timeframe,observedAt:x.observedAt,regime:x.regime,
    features:Object.fromEntries(FIELDS.map(field=>[field,x.features[field]])) as Record<Feature,number>,
    ...(x.attemptId?{attemptId:x.attemptId}:{})};
}

export function observeAiMarketChange(previous: AiMarketObservation | undefined, current: AiMarketObservation | undefined) {
  const baseline=captureAiMarketObservation(previous),sample=captureAiMarketObservation(current);
  const unavailable=(reason:string)=>({version:1,mode:'observe',status:'unavailable',reason,action:'none',baseline:baseline??null,current:sample??null});
  if(!sample)return unavailable('current_features_missing');
  if(!baseline?.attemptId||previous?.version!==1)return unavailable('attempt_baseline_missing');
  if(baseline.symbol!==sample.symbol||baseline.source!==sample.source||baseline.timeframe!==sample.timeframe)return unavailable('market_identity_changed');
  if(sample.observedAt<baseline.observedAt)return unavailable('observation_time_reversed');
  const priceChangePct=(sample.features.entry/baseline.features.entry-1)*100;
  const deltas=Object.fromEntries(FIELDS.map(field=>[field,sample.features[field]-baseline.features[field]]));
  if(!Number.isFinite(priceChangePct)||Object.values(deltas).some(value=>!Number.isFinite(value)))return unavailable('feature_delta_overflow');
  return {version:1,mode:'observe',status:'comparable',reason:null,action:'none',baseline,current:sample,
    elapsedMs:sample.observedAt-baseline.observedAt,regimeChanged:sample.regime!==baseline.regime,priceChangePct,featureDeltas:deltas,
    limitations:['Changes are relative to the last recorded AI attempt, not necessarily an adopted choice.',
      'Feature changes and regime switches do not establish useful refresh thresholds; no request, cache reuse or trade is triggered.']};
}
