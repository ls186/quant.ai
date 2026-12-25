import type { Client } from "@libsql/client";
import { latchAccountHalt } from "./accountSafety";
import type { AccountHalt } from "./accountSafety";
import { createLogger } from "../utils/loggerUtils";
import { tradingErrorMessage } from "../utils/tradingErrorMessage";
import { ExchangeReadUnavailableError } from "./exchangeReadFailure";

export const NATIVE_PROTECTION_FAILURE_KEY="safety:native_protection_failure";
const logger=createLogger({name:"native-protection",level:"info"});

export async function getNativeProtectionFailure(db: Client, halt: AccountHalt | null) {
  if (!halt) return null;
  const rows = await db.execute({sql:"SELECT value FROM system_config WHERE key=?",args:[NATIVE_PROTECTION_FAILURE_KEY]});
  if (!rows.rows.length) return null;
  const failure = JSON.parse(String(rows.rows[0].value));
  if (failure.haltTriggeredAt !== (halt.initialTriggeredAt ?? halt.triggeredAt)) return null;
  return {failedAt:failure.failedAt,stage:failure.stage,kind:failure.kind,contract:failure.contract,
    message:tradingErrorMessage(failure.message)};
}

export class NativeProtectionError extends Error {
  readonly contract:string|null;
  readonly kind: "exchange_read_unavailable" | "protection_verification_failed";
  constructor(readonly stage:string,contract:string|undefined,cause:unknown){
    const safeContract=contract?tradingErrorMessage(contract):null;
    super(`原生止损 ${stage}${safeContract?` (${safeContract})`:""}: ${cause instanceof ExchangeReadUnavailableError ? "交易所查询暂不可用，尚未完成保护核验；" : ""}${tradingErrorMessage(cause)}`);
    this.contract=safeContract;this.name="NativeProtectionError";
    this.kind=cause instanceof ExchangeReadUnavailableError ? "exchange_read_unavailable" : "protection_verification_failed";
    // Do not attach an unredacted cause: log serializers may traverse it.
  }
}

/** Preserve the first diagnostic for this halt; neither a retry nor success unlocks it. */
export async function recordNativeProtectionFailure(db:Client,error:NativeProtectionError){
  const isTransientRead = error.kind === "exchange_read_unavailable" &&
    ["get_positions", "sync_position", "cleanup_stop"].includes(error.stage);
  let halt;
  try{halt=await latchAccountHalt(db,"native_stop_verification_failed",false,{transientRead:isTransientRead});}
  catch(haltError){throw new AggregateError([error,new Error(tradingErrorMessage(haltError))],`原生保护失败且账户暂停未落库: ${error.message}; ${tradingErrorMessage(haltError)}`);}
  const failedAt=new Date().toISOString();
  const failure={haltTriggeredAt:halt.initialTriggeredAt??halt.triggeredAt,failedAt,stage:error.stage,kind:error.kind,contract:error.contract,message:error.message};
  try{
    await db.batch([{sql:`INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at
      WHERE COALESCE(json_extract(CASE WHEN json_valid(system_config.value) THEN system_config.value ELSE '{}' END,'$.haltTriggeredAt'),'')<>json_extract(excluded.value,'$.haltTriggeredAt')`,
      args:[NATIVE_PROTECTION_FAILURE_KEY,JSON.stringify(failure),failedAt]},
    {sql:`UPDATE system_config SET value=json_set(value,'$.lastFailureAt',?,'$.failureRevision',COALESCE(json_extract(value,'$.failureRevision'),0)+1,'$.autoRecoveryBlocked',
      CASE WHEN COALESCE(json_extract(value,'$.autoRecoveryBlocked'),0)=1 OR ?=1 THEN 1 ELSE 0 END),updated_at=? WHERE key=?`,
      args:[failedAt,error.kind !== "exchange_read_unavailable" || !["get_positions", "sync_position", "cleanup_stop"].includes(error.stage) ? 1 : 0,failedAt,NATIVE_PROTECTION_FAILURE_KEY]},
    {sql:"INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING",
      args:["safety:account_halt",JSON.stringify(halt),failedAt]}], "write");
  }catch(diagnosticError){
    await latchAccountHalt(db,"native_protection_diagnostic_failed",false);
    logger.error(`原生止损故障详情保存失败，账户已保持熔断: ${tradingErrorMessage(diagnosticError)}`);}
}
