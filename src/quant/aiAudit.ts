import { createHash, randomUUID } from "node:crypto";
import type { LlmClientConfig } from "../agents/llmConfig";
import type { QuantConfig } from "./strategies";
import { initQuantStorage, quantDb as db } from "./storage";
import { quantEnvironment } from "./environment";

export const QUANT_SELECTION_PROTOCOL = 8;
export type QuantSelectionAttribution = {source:string;decisionId?:string;confidence?:number;model?:string;protocol?:number};
const hash=(text:string)=>createHash("sha256").update(text).digest("hex");
export function aiProviderIdentity(config:LlmClientConfig){
  // Neither API keys nor URL credentials/query values are persisted.
  const url=new URL(config.baseUrl);
  return {model:config.modelName,provider:url.origin,endpointHash:hash(config.baseUrl)};
}
export async function startAiAttempt(symbol:string,config:QuantConfig,provider:LlmClientConfig,context:unknown,prompt:string,observedAt:number){
  await initQuantStorage();
  const id=randomUUID(),identity=aiProviderIdentity(provider),input=JSON.stringify(context),environment=quantEnvironment().id;
  await db.execute({sql:`INSERT INTO quant_ai_attempts(id,symbol,execution,environment,model,provider,endpoint_hash,protocol,input_hash,input_json,prompt_hash,prompt,config_json,observed_at,created_at,status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'started')`,args:[id,symbol,config.execution,environment,identity.model,identity.provider,identity.endpointHash,QUANT_SELECTION_PROTOCOL,
      hash(input),input,hash(prompt),prompt,JSON.stringify(config),Number.isFinite(observedAt)?observedAt:0,Date.now()]});
  return {id,...identity,protocol:QUANT_SELECTION_PROTOCOL};
}
