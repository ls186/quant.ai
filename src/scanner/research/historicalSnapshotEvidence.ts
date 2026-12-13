import {tapeHash, type ExecutionChainTape, type ChainFrame} from "./executionChainTape";

export const snapshotParts = ["account", "market", "ai"] as const;
export type SnapshotReceipt = {
  symbol:string; at:number; part:typeof snapshotParts[number];
  source:ExecutionChainTape["source"]; accountFingerprint:string;
  requestId:string; startedAt:number; completedAt:number; payloadSha256:string;
};
export type SnapshotEvidence = {
  protocol:"historical_snapshot_evidence_v1";
  maxAgeMs:number;
  receipts:SnapshotReceipt[];
};

/** Exact payload groups; account ownership is never inferred from symbol/time proximity. */
export function snapshotPayload(frame:ChainFrame, part:SnapshotReceipt["part"]) {
  if(part==="account") return {
    account:frame.account, externalPositions:frame.externalPositions,
    pendingOrders:frame.pendingOrders, funding:frame.funding,
  };
  if(part==="ai") return {ai:frame.ai??null,exitReview:frame.exitReview??null};
  return {
    price:frame.price,book:frame.book,candles:frame.candles,instrument:frame.instrument,
    accountTradingAllowed:frame.accountTradingAllowed,feeRate:frame.feeRate,
    fundingRate:frame.fundingRate,nextFundingTime:frame.nextFundingTime,fundingHistory:frame.fundingHistory,
  };
}

/** Receipts attest collection, not exchange authenticity or atomic cross-endpoint snapshots. */
export function verifySnapshotEvidence(tape:ExecutionChainTape, fingerprint:string, evidence:SnapshotEvidence) {
  if(evidence?.protocol!=="historical_snapshot_evidence_v1"||
    !Number.isSafeInteger(evidence.maxAgeMs)||evidence.maxAgeMs<0||evidence.maxAgeMs>60_000||
    !Array.isArray(evidence.receipts)) throw new Error("invalid_snapshot_evidence");
  const unused=new Set(evidence.receipts);
  const requests=new Set<string>();
  for(const asset of [tape,...(tape.companions??[])]) for(const frame of asset.frames) {
    for(const part of snapshotParts) {
      const matches=evidence.receipts.filter(r=>r.symbol===asset.symbol&&r.at===frame.at&&r.part===part);
      if(matches.length!==1) throw new Error("missing_or_duplicate_snapshot_receipt");
      const r=matches[0];
      if(r.source!==asset.source||r.accountFingerprint!==fingerprint||!r.requestId?.trim()||
        !Number.isSafeInteger(r.startedAt)||!Number.isSafeInteger(r.completedAt)||
        r.startedAt<=0||r.startedAt>r.completedAt||r.completedAt>frame.at||
        frame.at-r.startedAt>evidence.maxAgeMs||
        (part==="ai"&&[frame.ai,frame.exitReview].some(d=>d&&d.recordedAt>r.completedAt))||
        r.payloadSha256!==tapeHash(snapshotPayload(frame,part)))
        throw new Error("snapshot_receipt_mismatch_or_stale");
      // One request may be shared across assets only when its payload and time are identical.
      const key=JSON.stringify([r.source,r.accountFingerprint,r.part,r.requestId]);
      if(requests.has(key)) {
        const prior=evidence.receipts.find(p=>p!==r&&JSON.stringify([p.source,p.accountFingerprint,p.part,p.requestId])===key)!;
        if(prior.at!==r.at||prior.startedAt!==r.startedAt||prior.completedAt!==r.completedAt||
          prior.payloadSha256!==r.payloadSha256) throw new Error("snapshot_request_reused");
      }
      requests.add(key);unused.delete(r);
    }
  }
  if(unused.size) throw new Error("unmatched_snapshot_receipt");
  return {frames:[tape,...(tape.companions??[])].reduce((n,a)=>n+a.frames.length,0),
    receipts:evidence.receipts.length,verifiedAuthenticity:false as const};
}
