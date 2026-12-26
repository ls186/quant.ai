import { AsyncLocalStorage } from "node:async_hooks";

// system_config.id is AUTOINCREMENT: deleting and recreating identical JSON
// creates a different authority even within the same millisecond.
export type ReductionVersion = { id: string; key: string; value: string; updatedAt: string };
export const nativeReductionDispatch = new AsyncLocalStorage<{
  version: ReductionVersion;
  positionUid: string;
  entryId: string;
  quantity: number;
  side: "long" | "short";
  environment: string;
  verify: (ownId:string) => Promise<void>;
}>();

export const currentReductionSql =
  "EXISTS (SELECT 1 FROM system_config WHERE id=? AND key=? AND value=? AND updated_at=?)";
export const versionArgs = (v: ReductionVersion) => [v.id,v.key,v.value,v.updatedAt];
export function pendingLegCloseSql(allowRevocation = false) {
  return `EXISTS (SELECT 1 FROM quant_order_intents
  WHERE environment=? AND action='close' AND status NOT IN ('completed','unfilled','aborted')
  ${allowRevocation ? "AND NOT (status='prepared' AND json_extract(context_json,'$.nativeReductionId') IS NOT NULL)" : ""}
  AND json_extract(context_json,'$.position.position_uid')=?)`;
}
