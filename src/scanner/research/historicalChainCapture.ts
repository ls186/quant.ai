import {createHash} from "node:crypto";
import {validateExecutionChainTape,type ExecutionChainTape} from "./executionChainTape";
import {verifySnapshotEvidence,type SnapshotEvidence} from "./historicalSnapshotEvidence";

export type HistoricalCapture = {
  protocol:"historical_chain_capture_v1"; accountFingerprint:string; sourceVersion:string;
  source:"binance:testnet"|"okx:testnet"; capturedAt:number; tapeSha256:string;
  snapshotEvidence?:SnapshotEvidence;
};
/** Hash proves file integrity, not authenticity. Never fill absent history with fixture defaults. */
export function importHistoricalChainCapture(manifest:HistoricalCapture,bytes:Buffer):ExecutionChainTape {
  if(manifest.protocol!=="historical_chain_capture_v1"||!["binance:testnet","okx:testnet"].includes(manifest.source)||
    !manifest.accountFingerprint?.trim()||!manifest.sourceVersion?.trim()||
    !Number.isSafeInteger(manifest.capturedAt)||manifest.capturedAt<=0||
    createHash("sha256").update(bytes).digest("hex")!==manifest.tapeSha256)
    throw new Error("invalid_historical_capture_provenance");
  const tape=validateExecutionChainTape(JSON.parse(bytes.toString("utf8")));
  for(const asset of [tape,...(tape.companions||[])]) {
    if(asset.dataKind!=="historical_snapshot"||asset.source!==manifest.source||
      asset.frames.some(f=>f.at>manifest.capturedAt||!f.funding)||
      !asset.frames[0].ai)
      throw new Error("incomplete_historical_capture");
  }
  if(manifest.snapshotEvidence) verifySnapshotEvidence(tape,manifest.accountFingerprint,manifest.snapshotEvidence);
  return tape;
}
