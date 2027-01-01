import type { Admission } from "../portfolio/admission";
import type { TerminalBatch } from "./conditionalRisk";
import { dispatchExecutionGuard } from "./decisionDispatch";
import { assertLocalEntryPolicy } from "./instrumentEntryGuard";
import type { Client } from "@libsql/client";
import { checkExecutionOwner } from "../quant/environment";
import { getRuntimeStringUncached } from "../utils/runtimeConfig";
import { OrderNotSubmittedError } from "./orderSubmissionError";

/** Read-only dispatch check. A lost binding must never be recreated by an in-flight order. */
export async function assertDispatchOpen(db: Pick<Client, "execute">, environment: string, admission?: Admission) {
  try {
    await admission?.check(db);
    if (!await checkExecutionOwner(db, environment)) throw Error("执行库绑定丢失，禁止增加风险");
    const mode = await getRuntimeStringUncached("OPERATION_SAFETY_MODE", "normal", db);
    if (mode !== "normal" || (await db.execute("SELECT 1 FROM system_config WHERE key='safety:account_halt'")).rows.length)
      throw Error("account_safety_blocked");
  } catch (error) {
    throw error instanceof OrderNotSubmittedError ? error : new OrderNotSubmittedError(error);
  }
}

export type LocalCheck = (reader: Pick<Client, "execute">) => Promise<void>;
export type FinalAuthorization = (claim?: (check: LocalCheck) => Promise<void>) => Promise<void>;

// Never hold the writer across exchange, catalog or scheduler calls. Pin the
// latest committed state while checking local authority and all stop evidence.
export function finalAuthorization(db: Client, environment: string, symbol: string,
  batch: TerminalBatch | undefined, admission?: Admission,
  options?: { stockMode?: string; stockCapacity?: LocalCheck; feature?: string }): FinalAuthorization {
  const check: LocalCheck = async reader => {
    if (await dispatchExecutionGuard(reader)) throw new OrderNotSubmittedError("decision_changed");
    const feature = options?.feature;
    if (feature && (await getRuntimeStringUncached(feature, process.env[feature] || "false", reader)).trim().toLowerCase() !== "true")
      throw new OrderNotSubmittedError("resting_authorization_changed");
    await assertLocalEntryPolicy(reader, symbol, options?.stockMode);
    if (options?.stockCapacity) await options.stockCapacity(reader);
    await batch?.read(reader);
    await assertDispatchOpen(reader, environment, admission);
  };
  const local = async () => {
    // libSQL detaches the connection on transaction(), destroying a private
    // :memory: journal. Fence concurrent writes on its only connection instead.
    if (db.protocol === "file") {
      const main = (await db.execute("SELECT file, total_changes() AS writes FROM pragma_database_list WHERE name='main'")).rows[0];
      if (main?.file === "") {
        await check(db);
        const end = (await db.execute("SELECT total_changes() AS writes")).rows[0];
        if (end?.writes !== main.writes) throw new OrderNotSubmittedError("decision_changed");
        return;
      }
    }
    const tx = await db.transaction("write");
    try {
      await check(tx);
      await tx.commit();
    } finally { tx.close(); }
  };
  return async claim => {
    const run = claim ? () => claim(check) : local;
    try {
      if (batch) await batch.protect(run);
      else await run();
    } catch (error) {
      throw error instanceof OrderNotSubmittedError ? error : new OrderNotSubmittedError(error);
    }
  };
}
