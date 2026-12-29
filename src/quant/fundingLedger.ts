import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { assertQuantEnvironment, quantEnvironment, readExecutionEnvironmentBinding } from "./environment";
import { initQuantStorage } from "./storage";
import { fundingBillsHash, fundingHash, readFundingEvidence } from "./fundingEvidence";
import { positionFundingStatus } from "./positionFunding";
import type { FundingPayment } from "../services/fundingPayments";

const DAY = 86400000;
const inflight = new WeakMap<Client, Promise<void>>();

function matchesRecordedBill(payload: unknown, bill: FundingPayment): boolean {
  try {
    const recorded = JSON.parse(String(payload));
    return recorded !== null && typeof recorded === "object" &&
      recorded.id === bill.id && recorded.contract === bill.contract && recorded.currency === bill.currency &&
      recorded.amount === bill.amount && recorded.timestamp === bill.timestamp;
  } catch { return false; }
}

/** Account-level ledger. A funding bill's posting time is not proof of strategy/position ownership. */
export async function syncQuantFunding(db: Client, client: Pick<IExchangeClient, "getFundingPayments">,
  options: { now?: number; maxAgeMs?: number } = {}) {
  const running = inflight.get(db);
  if (running) { await running; return syncQuantFunding(db, client, options); }
  let fundingEnvironmentId: string | undefined;
  const task = (async () => {
    await initQuantStorage(db);
    const saved = await readExecutionEnvironmentBinding(db);
    if (!saved) throw new Error("资金费账本缺少账户/环境绑定");
    const environment = assertQuantEnvironment(saved.network, saved.id);
    fundingEnvironmentId = environment.id;
    const now = options.now ?? Date.now(), maxAge = options.maxAgeMs ?? 60000;
    if (!Number.isSafeInteger(now) || now <= 0 || !Number.isFinite(maxAge) || maxAge < 0 || maxAge > 60000) throw new Error("资金费核验时效无效");
    const { checkpoint: previous, evidence: cached } = await readFundingEvidence(db, environment.id, now);
    assertQuantEnvironment(saved.network, environment.id);
    if (previous && cached.queryVerified && Number(previous.through) <= now && now - Number(previous.through) < maxAge) return;
    const firstFill = (await db.execute({ sql: "SELECT MIN(timestamp) AS first FROM quant_exchange_fills WHERE environment=?", args: [environment.id] })).rows[0]?.first;
    const today = Math.floor((now + 28800000) / DAY) * DAY - 28800000;
    // Newly proven historical fills can precede the first account checkpoint.
    // Extend only after re-reading and verifying the entire retained interval.
    const priorOrigin = previous ? Number(previous.origin) : today;
    const origin = Math.min(priorOrigin, firstFill == null ? priorOrigin : Number(firstFill));
    const through = previous ? Number(previous.through) : origin;
    // Leave one day inside the documented retention boundary. A gap is never accepted as a zero bill.
    if (![origin, through].every(t => Number.isSafeInteger(t) && t > 0 && t <= now) || through < origin || through < now - 79 * DAY)
      throw new Error("资金费账本有超过自动查询范围的缺口，需历史账单核验");
    if (!client.getFundingPayments) throw new Error("交易所不支持实际资金费账单核验");
    // Re-read the whole retained window, including closed positions and late-posted bills.
    const startTime = Math.max(origin, now - 79 * DAY);
    const bills = await client.getFundingPayments({ startTime, endTime: now });
    assertQuantEnvironment(saved.network, environment.id);
    const tx = await db.transaction("write");
    try {
      const bound = await readExecutionEnvironmentBinding(tx);
      if (!bound || bound.id !== environment.id) throw new Error("核验期间资金费账本绑定变化");
      if (!Array.isArray(bills)) throw new Error("资金费列表无效");
      const seen = new Set<string>();
      for (const bill of bills) {
        if (typeof bill.id !== "string" || !bill.id || !/^[A-Z0-9]+_USDT$/.test(bill.contract) || bill.currency !== "USDT" ||
            !Number.isFinite(bill.amount) || !Number.isSafeInteger(bill.timestamp) || bill.timestamp < startTime || bill.timestamp > now || seen.has(bill.id))
          throw new Error("资金费账单字段或唯一编号无效");
        seen.add(bill.id);
        const payload = JSON.stringify(bill);
        const old = (await tx.execute({ sql: "SELECT * FROM quant_funding_payments WHERE environment=? AND bill_id=?", args: [environment.id, bill.id] })).rows[0];
        // Compare financial fields, retaining the original receipt even if JSON key order changes.
        if (old && (!matchesRecordedBill(old.payload, bill) || old.contract !== bill.contract || old.amount !== bill.amount || old.timestamp !== bill.timestamp))
          throw new Error("已记账资金费内容变化，需核验交易所账单");
        if (!old) await tx.execute({ sql: "INSERT INTO quant_funding_payments(environment,bill_id,contract,amount,timestamp,payload) VALUES(?,?,?,?,?,?)",
          args: [environment.id, bill.id, bill.contract, bill.amount, bill.timestamp, payload] });
      }
      const oldBills = await tx.execute({ sql: "SELECT bill_id FROM quant_funding_payments WHERE environment=? AND timestamp BETWEEN ? AND ?",
        args: [environment.id, startTime, now] });
      if (oldBills.rows.some(row => !seen.has(String(row.bill_id)))) throw new Error("资金费历史返回缺失已记账记录，不能证明查询完整");
      const proof = { protocol: 1, environment: environment.id, origin, from: startTime, through: now,
        verifiedAt: Math.max(Date.now(), now), billCount: bills.length, billsHash: fundingBillsHash(bills) };
      const proofId = fundingHash(proof), proofPayload = JSON.stringify(proof);
      const oldProof = (await tx.execute({ sql: "SELECT * FROM quant_funding_verifications WHERE id=?", args: [proofId] })).rows[0];
      if (oldProof && (oldProof.payload !== proofPayload || oldProof.environment !== environment.id || oldProof.through !== now))
        throw new Error("资金费查询凭据内容变化，需核验历史证据");
      if (!oldProof) await tx.execute({ sql: "INSERT INTO quant_funding_verifications(id,environment,through,payload) VALUES(?,?,?,?)",
        args: [proofId, environment.id, now, proofPayload] });
      await tx.execute({ sql: "INSERT INTO quant_funding_sync(environment,origin,through) VALUES(?,?,?) ON CONFLICT(environment) DO UPDATE SET origin=MIN(origin,excluded.origin),through=MAX(through,excluded.through),last_error=NULL",
        args: [environment.id, origin, now] });
      await tx.commit();
    } finally { tx.close(); }
    // An imported future/corrupt proof or a concurrent writer must not leave the
    // current checkpoint unverifiable while this call reports successful admission.
    const refreshed = await readFundingEvidence(db, environment.id, now);
    assertQuantEnvironment(saved.network, environment.id);
    if (!refreshed.evidence.queryVerified)
      throw new Error(`资金费刷新后证据仍不可核验：${[...refreshed.evidence.issues,...refreshed.evidence.missing].join("；")}`);
  })();
  inflight.set(db, task);
  try { await task; }
  catch (error) {
    // A failed refresh invalidates cached success without advancing the last fully queried boundary.
    if (fundingEnvironmentId) await db.execute({ sql: "UPDATE quant_funding_sync SET last_error=? WHERE environment=?", args: [String(error),fundingEnvironmentId] }).catch(() => {});
    throw error;
  } finally { if (inflight.get(db) === task) inflight.delete(db); }
}

/** Read-only dashboard: never issues exchange requests when the user opens a panel. */
export async function quantFundingStatus(db: Client, now = Date.now()) {
  await initQuantStorage(db);
  let environment: { id: string } | null;
  try {
    environment = await readExecutionEnvironmentBinding(db);
  } catch (error) {
    return {
      scope: "account",
      status: "error",
      positionAttribution: false,
      error: String((error as Error)?.message || error),
    };
  }
  if (!environment) return { scope: "account", status: "not_initialized", positionAttribution: false };
  if (environment.id !== quantEnvironment().id) return { scope: "account", status: "environment_mismatch", positionAttribution: false,
    environment: environment.id, error: "当前账户或网络与资金费账本不一致，不能显示为当前账户收益" };
  const { checkpoint, payments, evidence } = await readFundingEvidence(db, environment.id, now);
  const day = Math.floor((now + 28800000) / DAY) * DAY - 28800000;
  const totalsVerified = evidence.account !== null;
  return { scope: "account", positionAttribution: false, environment: environment.id,
    positionSettlements: await positionFundingStatus(db, environment.id),
    status: checkpoint?.last_error || evidence.issues.length ? "error" : evidence.queryVerified ? "fresh" : "stale",
    error: checkpoint?.last_error || evidence.issues.join("；") || (!evidence.queryVerified ? evidence.missing[0] : null),
    from: evidence.from, through: checkpoint ? Number(checkpoint.through) : null, totalsVerified,
    bills: evidence.account?.bills ?? null, net: evidence.account?.net ?? null,
    dailyPaid: totalsVerified ? payments.reduce((n,r) => n + (Number(r.timestamp)>=day ? Math.max(0,-Number(r.amount)) : 0),0) : null,
    dailyReceived: totalsVerified ? payments.reduce((n,r) => n + (Number(r.timestamp)>=day ? Math.max(0,Number(r.amount)) : 0),0) : null };
}
