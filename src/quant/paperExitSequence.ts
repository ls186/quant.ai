import { createExitReplay, type ExitObservationRow } from "./exitObservationReplay";
import type { FundingQuantityLeg } from "./fundingQuantityTimeline";
import { createHash, type Hash } from "node:crypto";

// This raw fingerprint is independent of the canonical replay digest. It
// also covers whitespace, unknown JSON fields and the exact SQL row identity.
export function fingerprintExitRow(hash: Hash, row: ExitObservationRow) {
  if (typeof row.payload !== "string" || typeof row.position_id !== "string" ||
    !Number.isSafeInteger(row.revision) || !Number.isSafeInteger(row.observed_at))
    throw new Error("纸面退出证据格式不可核验");
  // Most persisted JSON is ASCII. Avoid doubling its byte count at admission.
  // Preserve lone UTF-16 surrogates instead of converting them to U+FFFD.
  const encoding = /[\uD800-\uDFFF]/u.test(row.payload) ? "utf16le" : "utf8";
  hash.update(JSON.stringify([row.position_id,row.revision,row.observed_at,encoding,row.payload.length]));
  hash.update(row.payload,encoding);
}

/** Compact facts for one verified prefix. Never retain the JSON observations,
 * account, current mark, funding rates or policy decisions in the result. */
export type PaperExitSummary = ReturnType<ReturnType<typeof createPaperExitSequence>["snapshot"]>;
export function createPaperExitSequence() {
  const replay = createExitReplay();
  let raw: Hash | undefined = createHash("sha256");
  const legs: FundingQuantityLeg[] = [];
  let first: {id:string; entry:number; openedAt:number; side:string; quantity:number} | undefined;
  let remaining = 0, at = 0, feeBps: number | null = null;
  function append(row: ExitObservationRow) {
    if (raw && typeof row.payload === "string") fingerprintExitRow(raw,row);
    else raw=undefined; // Offline callers may supply already decoded evidence.
    let payload;
    try { payload = typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload as any; }
    catch { throw new Error("纸面账户退出或盈亏证据不完整"); }
    if (!replay.append({...row,payload})) throw new Error("纸面账户退出或盈亏证据不完整");
    const {event,quote,settlement,before} = payload;
    if (!first) {
      first = {id:event.positionId,entry:event.entry,openedAt:event.openedAt,side:event.side,quantity:event.quantity};
      feeBps = quote.feeBps;
    }
    if (row.position_id !== first.id || event.openedAt !== first.openedAt || event.entry !== first.entry ||
        event.side !== first.side) throw new Error("纸面资金费持仓身份与事件不匹配");
    if (quote.feeBps !== feeBps) feeBps = null;
    remaining = settlement?.remaining ?? event.quantity;
    at = event.observedAt;
    if (settlement) legs.push({at,quantity:settlement.quantity,lastHeldAt:before.lastObservedAt || first.openedAt});
  }
  function snapshot() {
    const result = replay.result();
    if (!first || !result.verified || result.positions !== 1 || !result.evidenceDigest)
      throw new Error("纸面账户退出或盈亏证据不完整");
    return {...first,at,remaining,feeBps,legs:legs.map(leg => ({...leg})),replay:result,
      fingerprint:raw?.copy().digest("hex")};
  }
  return {append,snapshot};
}

export function summarizePaperExits(rows: ExitObservationRow[], maximumRows: number, cutoffs: number[] = []) {
  if (!Number.isSafeInteger(maximumRows) || maximumRows < 1 || maximumRows > 100000 || rows.length > maximumRows)
    throw new Error("退出回放超出明确读取上限");
  const sequence = createPaperExitSequence(), prefixes = new Map<number,PaperExitSummary>();
  for (const row of rows) {
    sequence.append(row);
    if (cutoffs.includes(Number(row.observed_at))) prefixes.set(Number(row.observed_at),sequence.snapshot());
  }
  const full = sequence.snapshot();
  prefixes.set(full.at,full);
  return {full,prefixes};
}
