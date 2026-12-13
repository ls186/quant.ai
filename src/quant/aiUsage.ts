import { LLM_TOKEN_FIELDS, normalizeLlmUsage, type LlmTokenField } from "../utils/llmUsage";

type UsageRow = {environment: unknown; execution: unknown; provider: unknown; endpoint_hash: unknown; model: unknown; protocol: unknown; usage_json: unknown};
type Metric = {tokens: number | null; calls: number};

export function summarizeQuantAiUsage(rows: UsageRow[]) {
  type Group = {environment:string;execution:string;provider:string;endpointHash:string;model:string;protocol:number;attempts:number;reportedCalls:number} & Record<LlmTokenField,Metric>;
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const identity = {environment:String(row.environment),execution:String(row.execution),provider:String(row.provider),endpointHash:String(row.endpoint_hash),model:String(row.model),protocol:Number(row.protocol)};
    const key=JSON.stringify(identity);
    if (!groups.has(key)) groups.set(key,{...identity,attempts:0,reportedCalls:0,
      ...Object.fromEntries(LLM_TOKEN_FIELDS.map(field=>[field,{tokens:null,calls:0}])) as Record<LlmTokenField,Metric>});
    const group=groups.get(key)!;group.attempts++;
    let parsed: unknown;
    try {parsed=JSON.parse(String(row.usage_json));} catch {parsed=undefined;}
    const usage=normalizeLlmUsage(parsed);
    if(Object.keys(usage).length)group.reportedCalls++;
    for(const field of LLM_TOKEN_FIELDS)if(usage[field]!==undefined){
      group[field].tokens=(group[field].tokens??0)+usage[field]!;group[field].calls++;
    }
  }
  return {windowAttempts:rows.length,maximumAttempts:500,groups:[...groups.values()]};
}
