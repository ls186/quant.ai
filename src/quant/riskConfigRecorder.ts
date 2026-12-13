import { randomUUID } from "node:crypto";
import type { Client } from "@libsql/client";
import { createLogger } from "../utils/loggerUtils";
import { quantEnvironment } from "./environment";
import { captureRiskDecisionObservation, type RiskDecisionInput } from "./riskObservation";
import { RISK_CONFIG_EVENT, RISK_CONFIG_SAMPLE_MS } from "./riskConfigTimeline";

const logger = createLogger({ name: "risk-config-recorder", level: "info" });
type Database = Pick<Client, "execute">;
type State = { tail: Promise<void>; pending: number; lastWarning: number;
  saved: Map<string, { hash: string; at: number; basis: string }> };
const queues = new WeakMap<Database, State>();
const token = (v: unknown): v is string => typeof v === "string" && /^[\w:./-]{1,200}$/.test(v);

/** Bounded, best-effort sidecar: never await storage before a protective action. */
export function observeRiskConfiguration(db: Database, input: RiskDecisionInput, symbol: string): void {
  try {
    const note = JSON.parse(String(input.intentNote || "{}"))?.multiQuant;
    const environment = typeof note?.environment === "string" ? note.environment : note?.environment?.id;
    if (!/^(binance|okx|gate):(testnet|live):[a-f0-9]{24}$/.test(environment || "") ||
        environment !== quantEnvironment().id || !token(input.position.positionUid) || !token(symbol)) return;
    const observation = captureRiskDecisionObservation(input);
    if (!observation?.resolution || observation.completeness !== "resolved_parameters") return;
    let state = queues.get(db);
    if (!state) { state = { tail: Promise.resolve(), pending: 0, lastWarning: 0, saved: new Map() }; queues.set(db, state); }
    const warn = () => {
      if (Date.now() - state!.lastWarning >= 60_000) {
        state!.lastWarning = Date.now();
        logger.warn("有效风控观察未能保存，历史可能存在采样缺口；保护动作继续执行");
      }
    };
    if (state.pending >= 128) { warn(); return; }
    const key = JSON.stringify([environment, input.position.positionUid, input.monitor]);
    // Hash only structural risk parameters (ignore tick-by-tick markPrice/unrealizedPnl churn that defeated sampling dedup).
    const pos = observation.position as Record<string, unknown>;
    const basis = JSON.stringify({
      positionUid: pos.positionUid ?? null,
      side: pos.side ?? null,
      leverage: pos.leverage ?? null,
      entryPrice: pos.entryPrice ?? null,
      stopLoss: pos.stopLoss ?? null,
      profitTarget: pos.profitTarget ?? null,
      quantity: pos.quantity ?? null,
    });
    const at = observation.observedAt!;
    state.pending++;
    state.tail = state.tail.then(async () => {
      const previous = state!.saved.get(key);
      if (previous && (at <= previous.at || previous.hash === observation.resolution!.configHash &&
          previous.basis === basis && at - previous.at < RISK_CONFIG_SAMPLE_MS)) return;
      await db.execute({ sql: "INSERT INTO quant_events(id,symbol,strategy,bar_close,execution,status,reason,payload,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        args: [`risk-config:${randomUUID()}`, symbol, token(note?.strategy) ? note.strategy : "unknown", at,
          environment.split(":")[1], RISK_CONFIG_EVENT, "sampled_effective_configuration",
          JSON.stringify({ environment, positionUid: observation.position.positionUid, riskObservation: observation }), new Date(at).toISOString()] });
      state!.saved.delete(key);
      state!.saved.set(key, { hash: observation.resolution!.configHash, at, basis });
      if (state!.saved.size > 1024) state!.saved.delete(state!.saved.keys().next().value!);
    }).catch(warn).finally(() => { state!.pending--; });
  } catch { /* Legacy notes and missing diagnostic inputs cannot interrupt protection. */ }
}

/** Test/shutdown observation only; trading monitors must not await this queue. */
export async function flushRiskConfigurationObservations(db: Database): Promise<void> {
  await queues.get(db)?.tail;
}
