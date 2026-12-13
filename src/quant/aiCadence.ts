type Row = Record<string, unknown>;
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value !== 'unknown';

/** Compare adjacent attempts within the requested window only. Stored hashes are not replay verification. */
export function summarizeQuantAiCadence(rows: Row[]) {
  const groups = new Map<string, { identity: Record<string, unknown>; rows: Row[] }>();
  const ids = new Set<string>(); let unknownIdentityAttempts = 0;
  for(const row of rows){
    if(!text(row.id)||ids.has(row.id))throw new Error('duplicate_or_missing_ai_attempt_identity');
    ids.add(row.id);
    const fields=['symbol','environment','execution','provider','model'] as const;
    if(fields.some(field=>!text(row[field]))||!digest(row.endpoint_hash)||typeof row.protocol!=='number'||!Number.isSafeInteger(row.protocol)||row.protocol<1){
      unknownIdentityAttempts++;continue;
    }
    const identity={symbol:row.symbol,environment:row.environment,execution:row.execution,provider:row.provider,model:row.model,
      endpointHash:row.endpoint_hash,protocol:row.protocol},key=JSON.stringify(identity);
    if(!groups.has(key))groups.set(key,{identity,rows:[]});groups.get(key)!.rows.push(row);
  }
  return {scope:'adjacent_quant_attempts_inside_requested_window',attempts:rows.length,unknownIdentityAttempts,
    groups:[...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([,group])=>{
      const invalidTimeAttempts=group.rows.filter(row=>typeof row.created_at!=='number'||!Number.isSafeInteger(row.created_at)||row.created_at<0).length;
      const intervals:number[]=[],hashPairs={sameInput:0,differentInput:0,unknownInput:0,sameInputAndPrompt:0,sameInputDifferentPrompt:0,sameInputUnknownPrompt:0};
      // An unorderable attempt can lie between any two others; do not silently bridge over it.
      if(!invalidTimeAttempts){
        const ordered=[...group.rows].sort((a,b)=>Number(a.created_at)-Number(b.created_at)||String(a.id).localeCompare(String(b.id)));
        for(let i=1;i<ordered.length;i++){
          const before=ordered[i-1],current=ordered[i];intervals.push(Number(current.created_at)-Number(before.created_at));
          if(!digest(before.input_hash)||!digest(current.input_hash)){hashPairs.unknownInput++;continue;}
          if(before.input_hash!==current.input_hash){hashPairs.differentInput++;continue;}
          hashPairs.sameInput++;
          if(!digest(before.prompt_hash)||!digest(current.prompt_hash))hashPairs.sameInputUnknownPrompt++;
          else if(before.prompt_hash===current.prompt_hash)hashPairs.sameInputAndPrompt++;
          else hashPairs.sameInputDifferentPrompt++;
        }
      }
      intervals.sort((a,b)=>a-b);
      const percentile=(p:number)=>intervals.length?intervals[Math.max(0,Math.ceil(intervals.length*p)-1)]:null;
      return {...group.identity,attempts:group.rows.length,invalidTimeAttempts,
        intervalMs:{pairs:intervals.length,min:intervals.length?intervals[0]:null,p50:percentile(.5),p95:percentile(.95),p99:percentile(.99)},
        storedHashPairs:hashPairs};
    }),limitations:[
      'The first attempt per group has no preceding pair; no outside-window attempt is used.',
      'Different stored input hashes may reflect timestamps or unrelated context, not a material market-state change.',
      'Matching stored hashes do not prove raw input integrity, equivalent generation settings, safe response reuse or wasted calls.',
      'Missing identities are excluded from grouping; unorderable timestamps suppress the entire affected timeline.',
      'These are attempt-start intervals; overlapping calls, failures and retries are included and are not provider cache-hit measurements.'
    ]};
}
