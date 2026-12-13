import { createHash } from "node:crypto";
import type { Client, InValue, Row } from "@libsql/client";
import { protectiveStopMatches } from "../services/protectiveStopDetails";
import { PROTECTION_CHECK_INTERVAL_MS, PROTECTION_MAX_GAP_MS } from "./protectionEvidence";

export interface ProtectionTimelineInput {
  environment: string; positionUid: string; entryOrderId: string; contract: string; side: string;
  ruleVersion: { trialId: string; versionId: string; revision: number };
  policy: unknown; from: number; to: number; observedAt: number;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const instant = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const policyMatches = (actual: any, expected: unknown) => !!actual && !!expected &&
  Object.entries(expected).every(([key, value]) => typeof value === "number"
    ? finite(actual[key]) && Math.abs(actual[key] - value) <= Math.max(1, Math.abs(value)) * 1e-12 : actual[key] === value);

/** Bounded-memory verifier. Sampling coverage is not a claim about unobserved exchange state. */
export function protectionTimelineAccumulator(input: ProtectionTimelineInput) {
  const hash = createHash("sha256"), issues = new Set<string>();
  let rowCount = 0, samples = 0, failures = 0, legacy = 0, maxLatencyMs = 0;
  let protectionObserved = false, protectionParametersVerified = false;
  let firstAt: number | null = null, lastAt: number | null = null, maxGapMs = 0;
  const windowValid = instant(input.from) && instant(input.to) && input.to >= input.from && input.to <= input.observedAt;
  return {
    add(row: Row) {
      rowCount++;
      hash.update(JSON.stringify(row)).update("\n");
      try {
        const p = JSON.parse(String(row.payload)), at = Number(row.observed_at);
        if (row.id !== createHash("sha256").update(String(row.payload)).digest("hex") ||
            row.environment !== input.environment || row.position_uid !== input.positionUid ||
            !instant(at) || at > input.observedAt || ![1, 2, 3].includes(p.protocol) ||
            p.environment !== input.environment || p.positionUid !== input.positionUid || p.entryOrderId !== input.entryOrderId ||
            p.ruleVersion?.trialId !== input.ruleVersion.trialId || p.ruleVersion?.versionId !== input.ruleVersion.versionId ||
            p.ruleVersion?.revision !== input.ruleVersion.revision || p.contract !== input.contract || p.side !== input.side ||
            !policyMatches(p.policy, input.policy)) throw new Error("原生保护观察记录损坏或冻结归属不一致");
        if (p.protocol === 3 && (typeof p.checkId !== "string" || !p.checkId || p.observedAt !== at ||
            !instant(p.startedAt) || p.startedAt > at || !["verified", "failed"].includes(p.outcome)))
          throw new Error("原生保护巡检时间或结果不可核验");
        if (p.protocol === 3 && p.outcome === "failed") {
          if (typeof p.error !== "string" || !p.error) throw new Error("保护巡检失败缺少原因");
          // A request that overlaps the holding window and fails after the close still matters.
          if (windowValid && p.startedAt <= input.to && at >= input.from) {
            failures++;
            maxLatencyMs = Math.max(maxLatencyMs, at - p.startedAt);
          }
          return;
        }
        if (!p.id || !finite(p.price) || p.price <= 0 || !finite(p.policy.stopPrice) ||
            (input.side === "long" ? p.price < p.policy.stopPrice - Math.abs(p.policy.stopPrice) * 1e-12
              : p.price > p.policy.stopPrice + Math.abs(p.policy.stopPrice) * 1e-12))
          throw new Error("保护观察价格不满足冻结止损");
        const parametersVerified = p.protocol >= 2 && p.details?.id === p.id && p.details?.triggerPrice === p.price &&
          protectiveStopMatches(p.details, { contract: input.contract, side: input.side, price: p.policy.stopPrice }, at);
        if (p.protocol === 3 && !parametersVerified) throw new Error("保护巡检成功与交易所参数矛盾");
        if (!windowValid || at < input.from || at > input.to) return;
        protectionObserved = true;
        protectionParametersVerified ||= parametersVerified;
        if (p.protocol < 3) { legacy++; return; }
        if (lastAt !== null && at < lastAt) throw new Error("保护巡检凭据未按实际时间排序");
        maxGapMs = Math.max(maxGapMs, at - (lastAt ?? input.from));
        firstAt ??= at; lastAt = at; samples++;
        maxLatencyMs = Math.max(maxLatencyMs, at - p.startedAt);
      } catch (error) { issues.add(error instanceof Error ? error.message : String(error)); }
    },
    finish() {
      const missing: string[] = [];
      if (!windowValid) missing.push("保护巡检缺少完整持仓时间范围");
      else maxGapMs = Math.max(maxGapMs, input.to - (lastAt ?? input.from));
      if (!samples) missing.push("缺少带时间凭据的保护巡检，旧记录不能证明巡检覆盖");
      if (failures) missing.push(`持仓期间有 ${failures} 次保护巡检失败`);
      if (maxGapMs > PROTECTION_MAX_GAP_MS) missing.push(`保护巡检最大缺口 ${maxGapMs}ms 超过 ${PROTECTION_MAX_GAP_MS}ms`);
      if (maxLatencyMs > PROTECTION_CHECK_INTERVAL_MS) missing.push(`保护巡检最长耗时 ${maxLatencyMs}ms 超过 ${PROTECTION_CHECK_INTERVAL_MS}ms`);
      return { protocol: 1, status: issues.size ? "inconsistent" : missing.length ? "incomplete" : "sampled_verified",
        scope: "sampled_checks", continuousProtectionProven: false, from: windowValid ? input.from : null, to: windowValid ? input.to : null,
        samples, failures, legacy, firstAt, lastAt, maxGapMs: windowValid ? maxGapMs : null,
        maxLatencyMs: samples + failures ? maxLatencyMs : null,
        maxAllowedGapMs: PROTECTION_MAX_GAP_MS, maxAllowedLatencyMs: PROTECTION_CHECK_INTERVAL_MS,
        protectionObserved, protectionParametersVerified, issues: [...issues], missing,
        evidenceRows: rowCount, evidenceHash: hash.digest("hex") };
    },
  };
}

/** Use a read transaction or an immutable append boundary captured alongside the fill snapshot. */
export async function inspectProtectionTimeline(db: Pick<Client, "execute">, input: ProtectionTimelineInput, throughRowid?: number) {
  if (throughRowid !== undefined && (!Number.isSafeInteger(throughRowid) || throughRowid < 0)) throw new Error("保护巡检快照边界无效");
  const accumulator = protectionTimelineAccumulator(input);
  let cursor: { time: InValue; id: InValue } | undefined;
  for (;;) {
    const rows = (await db.execute({
      sql: `SELECT * FROM quant_protection_observations WHERE environment=? AND position_uid=?
        ${throughRowid !== undefined ? "AND rowid <= ?" : ""}
        ${cursor ? "AND (observed_at > ? OR (observed_at = ? AND id > ?))" : ""}
        ORDER BY observed_at,id LIMIT 1000`,
      args: [input.environment, input.positionUid, ...(throughRowid !== undefined ? [throughRowid] : []), ...(cursor ? [cursor.time, cursor.time, cursor.id] : [])],
    })).rows;
    for (const row of rows) accumulator.add(row);
    if (rows.length < 1000) return accumulator.finish();
    const last = rows[rows.length - 1];
    cursor = { time: last.observed_at as InValue, id: last.id as InValue };
  }
}
