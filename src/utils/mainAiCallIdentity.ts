import {createHash,randomUUID} from 'node:crypto';
import {quantEnvironment} from '../quant/environment';

/** Call attribution is a configuration snapshot, not proof of exchange execution. */
export function captureMainAiCallIdentity(baseUrl:string) {
  const environment=quantEnvironment();
  return {version:1 as const,callId:randomUUID(),environmentBasis:'configured_at_call_start' as const,
    environment:environment.id,execution:environment.network,
    provider:new URL(baseUrl).origin,endpointHash:createHash('sha256').update(baseUrl).digest('hex')};
}
