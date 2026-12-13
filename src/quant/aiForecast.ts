import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { Client, Transaction, Value } from "@libsql/client";
import { candleOpenTimeMs } from "../utils/candleTiming";
import { exchangeDecimal } from "../utils/exchangeDecimal";
import { closedRegimeCandles } from "../utils/closedRegimeCandles";
import { initQuantStorage, quantDb } from "./storage";

const HOUR = 3600000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const json = (value: unknown): any => { try { return JSON.parse(String(value)); } catch { return undefined; } };
import { type AiForecastTarget } from "./aiForecastTarget";
export { makeAiForecastTarget, type AiForecastTarget } from "./aiForecastTarget";

function targetOf(attempt: any, input = json(attempt.input_json)): AiForecastTarget | undefined {
  const target = input?.forecastTarget;
  if (![5, 6, 7, 8].includes(attempt.protocol) || target?.protocol !== 1 || target.kind !== "hourly_close_above_reference" || target.symbol !== attempt.symbol ||
      !/^(binance|okx|gate):(testnet|live)$/.test(target.source) || !Number.isSafeInteger(target.referenceClose) || target.referenceClose <= 0 ||
      target.referenceClose % HOUR !== 0 || target.targetClose !== target.referenceClose + 2 * HOUR ||
      typeof target.referencePrice !== "number" || !Number.isFinite(target.referencePrice) || target.referencePrice <= 0 ||
      !Number.isSafeInteger(attempt.observed_at) || Math.floor(attempt.observed_at / HOUR) * HOUR !== target.referenceClose ||
      !Number.isSafeInteger(attempt.created_at) || attempt.created_at < attempt.observed_at || attempt.created_at - attempt.observed_at >= 300000 ||
      hash(String(attempt.input_json)) !== attempt.input_hash || hash(String(attempt.prompt)) !== attempt.prompt_hash) return undefined;
  return target;
}
function probabilityOf(attempt: any, target: AiForecastTarget): number | undefined {
  // Include valid forecasts even if selection was rejected or paused; confidence filtering is not a forecast sampling rule.
  if (!Number.isSafeInteger(attempt.completed_at) || attempt.completed_at < attempt.created_at || attempt.completed_at >= target.targetClose - HOUR) return undefined;
  const response = json(String(attempt.response_text ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim());
  const p = response?.upProbability;
  return typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1 ? p : undefined;
}
function outcomeOf(row: any, attempt: any, target: AiForecastTarget, probability: number) {
  const proof = json(row?.payload);
  if (!proof || hash(String(row.payload)) !== row.digest || proof.protocol !== 1 || proof.attemptId !== attempt.id ||
      JSON.stringify(proof.target) !== JSON.stringify(target) || proof.probability !== probability ||
      !Number.isSafeInteger(proof.observedAt) || proof.observedAt < target.targetClose ||
      typeof proof.closePrice !== "number" || !Number.isFinite(proof.closePrice) || proof.closePrice <= 0 ||
      proof.outcome !== (proof.closePrice > target.referencePrice ? 1 : 0)) return undefined;
  return proof as { outcome: number; closePrice: number; observedAt: number };
}

type VerifiedForecast = { version: string; checkedAt: number; target?: AiForecastTarget; probability?: number; settled: boolean;
  priceMismatchAt?: number };
const verifiedWindows = new WeakMap<Client, Map<string, Map<string, VerifiedForecast>>>();
const settlementTails = new WeakMap<Client, Promise<unknown>>();
const AUDIT_INTERVAL_MS = 10 * 60_000;
const TARGET_CLOSE_GRACE_MS = 60_000;
const READ_BATCH_SIZE = 16;
const MAX_CACHED_SYMBOLS = 128;
const versionOf = (row: any) => JSON.stringify([row.completed_at, row.input_hash, row.prompt_hash, row.has_response, row.outcome_digest]);
type ForecastCandles = any[] | (() => Promise<any[] | undefined>);
export type ConfirmForecastClose = (closeAt: number) => Promise<number | undefined>;

/** Serialize evidence writes per client; a caller with newer candles must not be lost to in-flight coalescing. */
export function settleAiForecasts(symbol: string, source: string, hourly: ForecastCandles, now: number, db: Client = quantDb, confirmClose?: ConfirmForecastClose) {
  const task = (settlementTails.get(db) || Promise.resolve()).then(() => settleForecastWindow(symbol, source, hourly, now, db, confirmClose));
  settlementTails.set(db, task.catch(() => {}));
  return task;
}

/** Small state reads on every scan; immutable inputs are read once, then re-audited in yielding batches. */
async function settleForecastWindow(symbol: string, source: string, hourly: ForecastCandles, now: number, db: Client, confirmClose?: ConfirmForecastClose) {
  await initQuantStorage(db);
  const states = (await db.execute({ sql: `SELECT a.*,o.digest AS outcome_digest
    FROM (SELECT id,completed_at,input_hash,prompt_hash,(response_text IS NOT NULL AND response_text!='') AS has_response
      FROM quant_ai_attempts WHERE symbol=? AND protocol IN (5,6,7,8) ORDER BY created_at DESC,id DESC LIMIT 500) a
    LEFT JOIN quant_ai_forecast_outcomes o ON o.attempt_id=a.id`, args: [symbol] })).rows;
  if (!states.length) return;
  let windows = verifiedWindows.get(db);
  if (!windows) { windows = new Map(); verifiedWindows.set(db, windows); }
  const verified = windows.get(symbol) || new Map<string, VerifiedForecast>();
  windows.delete(symbol); windows.set(symbol, verified);
  while (windows.size > MAX_CACHED_SYMBOLS) windows.delete(windows.keys().next().value!);
  const ids = new Set(states.map(row => String(row.id)));
  for (const id of verified.keys()) if (!ids.has(id)) verified.delete(id);
  const needed = states.filter(row => {
    // Incomplete calls can finish later; never memoize them as an invalid completed forecast.
    if (row.outcome_digest == null && (row.completed_at == null || !row.has_response)) { verified.delete(String(row.id)); return false; }
    const prior = verified.get(String(row.id));
    return !prior || prior.version !== versionOf(row) || now < prior.checkedAt || now - prior.checkedAt >= AUDIT_INTERVAL_MS;
  });
  for (let offset = 0; offset < needed.length; offset += READ_BATCH_SIZE) {
    // Let risk timers and HTTP handlers run between bounded blocks of JSON/hash work.
    await new Promise<void>(resolve => setImmediate(resolve));
    const batch = needed.slice(offset, offset + READ_BATCH_SIZE);
    const attempts = (await db.execute({sql: `SELECT a.*,o.payload AS outcome_payload,o.digest AS outcome_digest
      FROM quant_ai_attempts a LEFT JOIN quant_ai_forecast_outcomes o ON o.attempt_id=a.id
      WHERE a.id IN (${batch.map(() => '?').join(',')})`, args: batch.map(row => row.id)})).rows;
    for (const attempt of attempts) {
      const target = targetOf(attempt), probability = target ? probabilityOf(attempt, target) : undefined;
      const existing = attempt.outcome_payload == null ? undefined : {payload:attempt.outcome_payload,digest:attempt.outcome_digest};
      if (existing && (!target || probability === undefined || !outcomeOf(existing, attempt, target, probability))) {
        verified.delete(String(attempt.id));
        throw new Error("AI 预测核验凭据不一致");
      }
      const version = versionOf({...attempt,has_response:attempt.response_text ? 1 : 0});
      const previous = verified.get(String(attempt.id));
      verified.set(String(attempt.id), {version,checkedAt:now,target,probability,settled:!!existing,
        priceMismatchAt:previous?.version === version ? previous.priceMismatchAt : undefined});
    }
  }
  let candles: Map<number, any> | undefined;
  let referenceMismatch = false;
  let targetMismatch = false;
  const confirmedCloses = new Map<number, number | undefined>();
  for (const row of states) {
    const checked = verified.get(String(row.id));
    if (!checked || checked.settled) continue;
    const { target, probability } = checked;
    if (!target || probability === undefined || target.source !== source || target.targetClose > now - (confirmClose ? TARGET_CLOSE_GRACE_MS : 0)) continue;
    const mismatchAt = checked.priceMismatchAt;
    if (mismatchAt !== undefined && now >= mismatchAt && now - mismatchAt < AUDIT_INTERVAL_MS) continue;
    if (!candles) {
      const rows = typeof hourly === 'function' ? await hourly() : hourly;
      if (!rows) return;
      candles = new Map(closedRegimeCandles(rows, HOUR, now, 1).map(row => [candleOpenTimeMs(row)! + HOUR, row]));
    }
    const reference = candles.get(target.referenceClose), end = candles.get(target.targetClose);
    if (!reference || !end) continue; // A long downtime stays visibly unresolved; never use a later price instead.
    if (exchangeDecimal(reference.c, "预测基准复核") !== target.referencePrice) {
      checked.priceMismatchAt = now;
      referenceMismatch = true;
      continue;
    }
    const closePrice = exchangeDecimal(end.c, "预测目标收盘价");
    if (!(closePrice > 0)) throw new Error("AI 预测目标收盘价无效");
    if (confirmClose) {
      if (!confirmedCloses.has(target.targetClose))
        confirmedCloses.set(target.targetClose, await confirmClose(target.targetClose));
      const confirmed = confirmedCloses.get(target.targetClose);
      if (confirmed === undefined) return;
      if (confirmed !== closePrice) {
        checked.priceMismatchAt = now;
        targetMismatch = true;
        continue;
      }
    }
    const payload = JSON.stringify({protocol:1,attemptId:row.id,target,probability,closePrice,outcome:closePrice>target.referencePrice?1:0,observedAt:now});
    const digest = hash(payload);
    await db.execute({sql:"INSERT INTO quant_ai_forecast_outcomes(attempt_id,payload,digest) VALUES(?,?,?)",args:[row.id,payload,digest]});
    checked.settled = true;
    checked.version = versionOf({...row,outcome_digest:digest});
  }
  if (referenceMismatch) throw new Error("AI 预测基准与同源历史数据不一致");
  if (targetMismatch) throw new Error("AI 预测目标收盘与同源分钟收盘不一致");
}

export async function aiForecastReport(db: Client = quantDb) {
  await initQuantStorage(db);
  const tx = await db.transaction("read");
  let rows;
  try {
    rows = await readAiForecastReportRows(tx);
    await tx.commit();
  } finally {
    tx.close();
  }
  return summarizeAiForecastRows(rows);
}

// The caller keeps one snapshot open across all batches, including for feedback.
export async function readAiForecastReportRows(tx: Transaction) {
  // Freeze and order only the narrow window keys. Sorting complete input/prompt
  // bodies here spills large temporary records even though the window is bounded.
  // Retain the old time index for legacy NULL-ID ties: another metadata index
  // could otherwise change their implicit rowid sampling across a migration.
  const ids = (await tx.execute(`SELECT report_rowid
    FROM (SELECT report_rowid,ROW_NUMBER() OVER (ORDER BY created_at,id) AS report_order
      FROM (SELECT rowid AS report_rowid,created_at,id FROM quant_ai_attempts INDEXED BY quant_ai_attempts_time
        ORDER BY created_at DESC,id DESC LIMIT 500))
    ORDER BY report_order`)).rows.map(row => row.report_rowid);
  const rows: Record<string, Value>[] = [];
  const batchSize = 32;
  for (let offset = 0; offset < ids.length; offset += batchSize) {
    await yieldToEventLoop();
    const batch = ids.slice(offset, offset + batchSize);
    const { rows: evidence } = await tx.execute({
      sql: `SELECT a.rowid AS report_rowid,a.*,o.payload AS outcome_payload,o.digest AS outcome_digest
        FROM quant_ai_attempts a LEFT JOIN quant_ai_forecast_outcomes o ON o.attempt_id=a.id
        WHERE a.rowid IN (${batch.map(() => "?").join(",")})`,
      args: batch,
    });
    const byId = new Map(evidence.map(({ report_rowid, ...row }) => [report_rowid, row]));
    for (const id of batch) {
      const row = byId.get(id);
      if (!row) throw new Error("AI 预测报告快照缺少已选中的记录");
      rows.push(row);
    }
  }
  return rows;
}

export async function summarizeAiForecastRows(rows: Awaited<ReturnType<typeof readAiForecastReportRows>>) {
  type Group = {environment:string;execution:string;provider:string;endpointHash:string;model:string;protocol:number;source:string;attempts:number;missingProbability:number;pending:number;invalidEvidence:number;evaluated:number;overlapping:number;samples:number;wins:number;sumSquaredError:number;bins:{from:number;to:number;samples:number;sumProbability:number;wins:number}[];lastEnd:Map<string,number>};
  const groups = new Map<string,Group>(); let legacy = 0, invalidTargets = 0;
  for (const [index,row] of rows.entries()) {
    // Verification reads captured rows only; release the event loop between
    // bounded blocks so HTTP handlers and protective timers remain responsive.
    if(index>0&&index%READ_BATCH_SIZE===0)await new Promise<void>(resolve=>setImmediate(resolve));
    const input = json(row.input_json);
    if (!input?.forecastTarget) { legacy++; continue; }
    const target = targetOf(row,input); if (!target) { invalidTargets++; continue; }
    const identity = {environment:String(row.environment),execution:String(row.execution),provider:String(row.provider),endpointHash:String(row.endpoint_hash),model:String(row.model),protocol:Number(row.protocol),source:target.source};
    const key = JSON.stringify(identity);
    if (!groups.has(key)) groups.set(key,{...identity,attempts:0,missingProbability:0,pending:0,invalidEvidence:0,evaluated:0,overlapping:0,samples:0,wins:0,sumSquaredError:0,bins:Array.from({length:5},(_,i)=>({from:i/5,to:(i+1)/5,samples:0,sumProbability:0,wins:0})),lastEnd:new Map()});
    const group = groups.get(key)!; group.attempts++;
    const probability = probabilityOf(row,target); if (probability === undefined) { group.missingProbability++; continue; }
    // Reserve windows before looking at outcomes, so missing results cannot select a more favorable later forecast.
    const overlap = target.referenceClose < (group.lastEnd.get(target.symbol) ?? 0);
    if (!overlap) group.lastEnd.set(target.symbol,target.targetClose);
    if (row.outcome_payload === null) { group.pending++; continue; }
    const outcome = outcomeOf({payload:row.outcome_payload,digest:row.outcome_digest},row,target,probability);
    if (!outcome) { group.invalidEvidence++; continue; }
    group.evaluated++; if (overlap) { group.overlapping++; continue; }
    group.samples++; group.wins+=outcome.outcome; group.sumSquaredError+=(probability-outcome.outcome)**2;
    const bin=group.bins[Math.min(4,Math.floor(probability*5))]; bin.samples++;bin.sumProbability+=probability;bin.wins+=outcome.outcome;
  }
  return {protocol:1,target:"已收盘小时基准之后第二个小时收盘价是否高于基准；相等记为未上涨",windowAttempts:rows.length,legacy,invalidTargets,minimumSamples:50,
    groups:[...groups.values()].map(({lastEnd,sumSquaredError,bins,...g})=>({...g,brier:g.samples?sumSquaredError/g.samples:null,constantHalfBrier:g.samples?0.25:null,
      observationSufficient:g.samples>=50,bins:bins.map(({sumProbability,...b})=>({...b,meanProbability:b.samples?sumProbability/b.samples:null,observedRate:b.samples?b.wins/b.samples:null}))})),
    limitations:["独立的市场方向预测，原选择置信度仍不是盈利概率；结果不改变策略、杠杆、预算或启用权限。",
      "包括暂停和低置信度未采用的有效预测，不以是否成交筛选；缺失、迟到及非法概率单独计数。",
      "最近 500 次 AI 调用；同币重叠窗口按事先时间顺序只取首个预测，跨币及不同时间仍可能相关。",
      "Brier 为概率与实际 0/1 结果的均方误差，越低越好；0.25 是始终预测 50% 的对照，不代表随机交易收益。",
      "分档展示平均预测概率与实际上涨频率；50 个不重叠样本仅是观察门槛，不证明概率已校准、策略盈利或达到正式盘要求。",
      "缺少目标时刻的同源已收盘数据继续待核验，停扫或长时间离线会延迟核验；不使用后续价格补齐。"]};
}
