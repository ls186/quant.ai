import { parentPort } from "node:worker_threads";
import { createPaperExitSequence, type PaperExitSummary } from "./paperExitSequence";
import type { ExitObservationRow } from "./exitObservationReplay";

export type ReplayBatch = {
  key: string; after: number; rows: ExitObservationRow[]; cutoffs: number[]; final: boolean;
};
export type ReplayReply = { after: number; summaries: PaperExitSummary[] } | { error: "missing" | "invalid" };

// No DB connection or account/market access. Inputs arrive in bounded pages
// from the client. Keep only the reducer and hash state of recent open legs.
const states = new Map<string,{count:number; sequence:ReturnType<typeof createPaperExitSequence>}>();
parentPort!.on("message", ({key,after,rows,cutoffs,final}: ReplayBatch) => {
  const state = after ? states.get(key) : {count:0,sequence:createPaperExitSequence()};
  states.delete(key);
  if (!state || state.count !== after) return parentPort!.postMessage({error:"missing"});
  try {
    const summaries: PaperExitSummary[] = [];
    for (const row of rows) {
      state.sequence.append(row);
      state.count++;
      if (cutoffs.includes(Number(row.observed_at)) || (final && row === rows.at(-1)))
        summaries.push(state.sequence.snapshot());
    }
    if (!final || summaries.at(-1)?.remaining !== 0) {
      if (states.size >= 64) states.delete(states.keys().next().value!);
      states.set(key,state);
    }
    parentPort!.postMessage({after:state.count,summaries} satisfies ReplayReply);
  } catch {
    parentPort!.postMessage({error:"invalid"});
  }
});
