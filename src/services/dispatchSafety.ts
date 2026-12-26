import type { Client } from "@libsql/client";
import { checkExecutionOwner } from "../quant/environment";
import { getRuntimeStringUncached } from "../utils/runtimeConfig";
import { OrderNotSubmittedError } from "./orderSubmissionError";

/** Read-only dispatch check. A lost binding must never be recreated by an in-flight order. */
export async function assertDispatchOpen(db: Client, environment: string, admission?: { check(): Promise<void> }) {
  try {
    await admission?.check();
    if (!await checkExecutionOwner(db, environment)) throw Error("执行库绑定丢失，禁止增加风险");
    const mode = await getRuntimeStringUncached("OPERATION_SAFETY_MODE", "normal", db);
    if (mode !== "normal" || (await db.execute("SELECT 1 FROM system_config WHERE key='safety:account_halt'")).rows.length)
      throw Error("account_safety_blocked");
  } catch (error) {
    throw error instanceof OrderNotSubmittedError ? error : new OrderNotSubmittedError(error);
  }
}
