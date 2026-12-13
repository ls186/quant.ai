import { createHash } from "node:crypto";
import type { Client, Row } from "@libsql/client";
import type { FundingPayment } from "../services/fundingPayments";

export const fundingHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function fundingBillsHash(bills: FundingPayment[]) {
  return fundingHash([...bills].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(b => [b.id,b.contract,b.currency,b.amount,b.timestamp]));
}

/** Cache and dashboard must verify the same atomic bill set as execution reports. No exchange calls. */
export async function readFundingEvidence(db: Client, environment: string, now: number) {
  // One atomic batch avoids yielding while a SQLite read lock blocks protective
  // maintenance on another connection. Keep the proof and its exact bill window
  // in the same snapshot; malformed JSON still goes to the evidence inspector.
  const [checkpoints, verifications, bills] = await db.batch([
    { sql: "SELECT * FROM quant_funding_sync WHERE environment=?", args: [environment] },
    { sql: "SELECT * FROM quant_funding_verifications WHERE environment=? ORDER BY through DESC,rowid DESC LIMIT 1", args: [environment] },
    { sql: `WITH latest AS (
        SELECT CASE WHEN json_valid(payload) THEN payload ELSE '{}' END AS proof
        FROM quant_funding_verifications WHERE environment=? ORDER BY through DESC,rowid DESC LIMIT 1
      ) SELECT p.* FROM quant_funding_payments p CROSS JOIN latest
      WHERE p.environment=? AND p.timestamp BETWEEN json_extract(latest.proof,'$.from') AND json_extract(latest.proof,'$.through')
      ORDER BY p.bill_id`, args: [environment, environment] },
  ], "read");
  const checkpoint = checkpoints.rows[0], verification = verifications.rows[0];
  let proof: any;
  try { proof = JSON.parse(String(verification?.payload)); } catch { /* Inspector reports the invalid proof. */ }
  const payments = Number.isSafeInteger(proof?.from) && Number.isSafeInteger(proof?.through) ? bills.rows : [];
  return { checkpoint, payments, evidence: inspectFundingEvidence({ environment, contract: "", from: proof?.from, to: Number(checkpoint?.through),
    observedAt: Math.max(now, Date.now()), checkpoint, verification, payments }) };
}

/** Account cash-flow evidence is deliberately not a time-based position allocation. */
export function inspectFundingEvidence(input: { environment: string; contract: string; from: number; to: number;
  observedAt: number; checkpoint?: Row; verification?: Row; payments: Row[] }) {
  const issues: string[] = [], missing: string[] = [];
  let from: number | null = null, through: number | null = null, verifiedAt: number | null = null;
  let payments: FundingPayment[] = [];
  const row = input.verification, checkpoint = input.checkpoint;
  if (!row) missing.push("资金费缺少不可变查询凭据，需重新核验账户账单");
  else {
    try {
      const proof = JSON.parse(String(row.payload));
      if (proof.protocol !== 1 || row.id !== fundingHash(proof) || proof.environment !== input.environment || row.environment !== input.environment ||
          ![proof.origin,proof.from,proof.through,proof.verifiedAt].every(t => Number.isSafeInteger(t) && t > 0) ||
          proof.origin > proof.from || proof.from > proof.through || proof.through > proof.verifiedAt || proof.verifiedAt > input.observedAt ||
          proof.through !== row.through || !Number.isSafeInteger(proof.billCount) || proof.billCount < 0) throw new Error("资金费查询凭据损坏或账户不一致");
      from = proof.from; through = proof.through; verifiedAt = proof.verifiedAt;
      const seen = new Set<string>();
      payments = input.payments.filter(r => Number(r.timestamp) >= proof.from && Number(r.timestamp) <= proof.through).map(r => {
        const b = JSON.parse(String(r.payload));
        if (r.environment !== input.environment || typeof b.id !== "string" || !b.id || b.id !== r.bill_id || b.contract !== r.contract ||
            !/^[A-Z0-9]+_USDT$/.test(b.contract) || b.currency !== "USDT" || !Number.isFinite(b.amount) || b.amount !== r.amount ||
            !Number.isSafeInteger(b.timestamp) || b.timestamp !== r.timestamp || seen.has(b.id)) throw new Error("资金费账单字段、归属或唯一编号不一致");
        seen.add(b.id); return b as FundingPayment;
      });
      if (payments.length !== proof.billCount || fundingBillsHash(payments) !== proof.billsHash) throw new Error("资金费账单与查询凭据不一致，记录缺失或变化");
      if (!checkpoint || Number(checkpoint.origin) !== proof.origin || Number(checkpoint.through) !== proof.through || checkpoint.environment !== input.environment)
        throw new Error("资金费查询进度与不可变凭据不一致");
      if (checkpoint.last_error) missing.push("最近一次资金费查询失败，不能沿用成功凭据作为当前验收");
      if (!(Number.isSafeInteger(input.from) && input.from > 0 && Number.isSafeInteger(input.to) && input.to >= input.from) ||
          proof.from > input.from || proof.through < input.to) missing.push("资金费查询窗口未覆盖本次执行验证的完整成交时段");
      if (input.observedAt - proof.through > 60000) missing.push("资金费查询凭据已过期，需刷新后重新核验执行证据");
    } catch (error) { issues.push(error instanceof Error ? error.message : String(error)); }
  }
  // Account verification never assigns bills to positions, including a verified empty query.
  const totals = (rows: FundingPayment[]) => ({ bills: rows.length, paid: rows.reduce((n,b) => n + Math.max(0,-b.amount),0),
    received: rows.reduce((n,b) => n + Math.max(0,b.amount),0), net: rows.reduce((n,b) => n + b.amount,0) });
  return { protocol: 1, scope: "account" as const, currency: "USDT", from, through, verifiedAt,
    queryVerified: !!row && !issues.length && missing.length === 0,
    positionAttribution: false, netPnlAfterFunding: null,
    account: issues.length || !row ? null : totals(payments),
    contract: issues.length || !row ? null : { name: input.contract, ...totals(payments.filter(b => b.contract === input.contract)) },
    issues, missing };
}
