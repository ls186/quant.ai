import { recoverRestingFillHistory } from "./restingFillHistory";
import { getExchangeCapabilities } from "../services/exchangeCapabilities";
import type { Client } from "@libsql/client";
import type { IExchangeClient } from "../services/exchangeClient";
import { tradingErrorMessage } from "../utils/tradingErrorMessage";
import { assertQuantEnvironment, quantEnvironment, readExecutionEnvironmentBinding } from "./environment";
import { fundingHash } from "./fundingEvidence";
import { UNPROVEN_SETTLEMENT, BINANCE_POSITION_FUNDING_DELAY_MS, binancePositionFundingRanges, matchBinancePositionFunding, matchOkxPositionFunding, type BinancePositionFundingWindow } from "./positionFundingMatch";
import type { ExecutionFill } from "../services/executionFills";
import type { OkxPositionStatement } from "../services/okxPositionHistory";
import { initQuantStorage } from "./storage";
import { createLogger } from "../utils/loggerUtils";
import { exchangeDecimal } from "../utils/exchangeDecimal";
import { inspectPositionFundingEvidence } from "./positionFundingEvidence";
import { EQUITY_FUNDING_PREFIX, readEquityFundingFills } from "./equityPositionFunding";

const logger = createLogger({ name: "position-funding", level: "info" });

// 无法独立证明仓位归属时保留待核验状态；
// 后台轮询仅在新成交写入后或显式调用 reconcilePositionFunding 时复核，避免每 15 分钟持续重复请求与告警刷屏。
const BINANCE_DETERMINISTIC_UNRESOLVABLE_ERRORS = [
  "Binance 仓位接近或跨越资金费结算，账单未提供方向，资金费归属待核验",
  "Binance 账户资金费账单与零资金费结算证据不一致",
] as const;

type FundingClient = Pick<IExchangeClient, "getPositionStatements" | "getExecutionFills" | "getFundingPayments"> &
  Partial<Pick<IExchangeClient, "getFundingRateHistory" | "getContractInfo">> & {
    getPositions?: (retries: number, options: {forceRefresh: true}) => Promise<Array<{contract: string}>>;
  };
type MatchResult = ReturnType<typeof matchBinancePositionFunding | typeof matchOkxPositionFunding>;
type ExchangeEvidence = { protocol: 1; statement: OkxPositionStatement; accountFills: ExecutionFill[] } |
  { protocol: 2; window: Omit<BinancePositionFundingWindow, "observedAt">; accountFills: ExecutionFill[] };
const inFlight = new WeakMap<Client, Map<string, Promise<MatchResult>>>();
async function localFills(db: Pick<Client, "execute">, environment: string, uid: string) {
  if (uid.startsWith(EQUITY_FUNDING_PREFIX)) return readEquityFundingFills(db, environment, uid);
  return (await db.execute({
    sql: "SELECT * FROM quant_exchange_fills WHERE environment=? AND position_uid=? ORDER BY contract,fill_id",
    args: [environment, uid],
  })).rows;
}

// readEquityFundingFills already requires an explicit CLOSED position with zero quantity.
async function activePositions(db: Pick<Client, "execute">, uid: string) {
  if (uid.startsWith(EQUITY_FUNDING_PREFIX)) return [];
  return (await db.execute({ sql: "SELECT quantity FROM positions WHERE position_uid=?", args: [uid] })).rows;
}

/** Reconcile a complete, exclusively owned position without rewriting trade PnL. */
export async function reconcilePositionFunding(db: Client, client: FundingClient, positionUid: string) {
  let tasks = inFlight.get(db);
  if (!tasks) { tasks = new Map(); inFlight.set(db, tasks); }
  const key = `${quantEnvironment().id}:${positionUid}`;
  const running = tasks.get(key);
  if (running) return running;
  const task = reconcileOnePosition(db, client, positionUid);
  tasks.set(key, task);
  try { return await task; }
  finally { if (tasks.get(key) === task) tasks.delete(key); }
}

async function reconcileOnePosition(db: Client, client: FundingClient, positionUid: string) {
  await initQuantStorage(db);
  const environment = quantEnvironment();
  const binance = environment.exchange === "binance";
  const supported = binance ? client.getFundingRateHistory && client.getFundingPayments : environment.exchange === "okx" && client.getPositionStatements;
  if (!supported) throw new Error("当前交易所尚无可核对的仓位资金费归属来源");
  assertQuantEnvironment(environment.network, environment.id);
  const assertBinding = async (connection: Pick<Client, "execute"> = db) => {
    assertQuantEnvironment(environment.network, environment.id);
    const bound = await readExecutionEnvironmentBinding(connection);
    if (!bound || bound.id !== environment.id) throw new Error("仓位资金费账户绑定不一致");
  };
  await assertBinding();
  try {
    const rows = await localFills(db, environment.id, positionUid);
    if (!rows.length || new Set(rows.map(row => row.contract)).size !== 1) throw new Error("仓位缺少唯一合约的逐笔成交");
    const from = Math.min(...rows.map(row => Number(row.timestamp))), through = Math.max(...rows.map(row => Number(row.timestamp)));
    const contract = String(rows[0].contract);
    const fillRange = { startTime: from, endTime: through };
    let evidence: ExchangeEvidence;
    if (binance) {
      const { journal, calendar, readyAt } = binancePositionFundingRanges(from, through);
      if (readyAt > Date.now()) throw new Error("Binance 仓位尚处于资金费结算缓冲期");
      const accountFills = await client.getExecutionFills(contract, fillRange);
      const rates = await client.getFundingRateHistory!(contract, calendar);
      const payments = (await client.getFundingPayments!(journal)).filter(payment => payment.contract === contract);
      const window: Omit<BinancePositionFundingWindow,"observedAt"> = { contract, from, through, rates, payments };
      if (!positionUid.startsWith(EQUITY_FUNDING_PREFIX) && client.getPositions &&
          rates.some(rate => Number(rate.t) >= journal.startTime)) {
        const positions = await client.getPositions(0, {forceRefresh:true});
        const checkedAt = Date.now();
        const exposure = positions.filter(p => !p.contract || p.contract === contract).map(p => p.contract);
        if (exposure.length) throw new Error(UNPROVEN_SETTLEMENT);
        const subsequent = await client.getExecutionFills(contract, {startTime: through+1, endTime: checkedAt});
        window.flat = {contract, checkedAt, through: checkedAt, positions: exposure, subsequent};
      }
      evidence = { protocol: 2, window, accountFills };
    } else {
      const statements = await client.getPositionStatements!(contract, { startTime: from, endTime: Date.now() });
      await assertBinding();
      const matches = statements.filter(s => s.createdAt === from && s.updatedAt === through && s.fullyClosed);
      if (matches.length !== 1) throw new Error("尚未找到唯一、完整覆盖本地成交的已平仓交易所费用记录");
      const statement = matches[0];
      const accountFills = await client.getExecutionFills(contract, fillRange);
      evidence = { protocol: 1, statement, accountFills };
    }
    await assertBinding();
    const tx = await db.transaction("write");
    try {
      await assertBinding(tx);
      const current = await localFills(tx, environment.id, positionUid);
      if (fundingHash(current) !== fundingHash(rows)) throw new Error("资金费查询期间本地成交发生变化");
      const positions = await activePositions(tx, positionUid);
      if (positions.some(p => exchangeDecimal(p.quantity, "本地仓位数量") !== 0))
        throw new Error("本地仓位尚未完全退出，不能确认最终资金费");
      const observedAt = Date.now();
      const raw = evidence.protocol === 2 ? { ...evidence, window: { ...evidence.window, observedAt } } : evidence;
      const result = raw.protocol === 2 ? matchBinancePositionFunding(environment.id, positionUid, raw.window, raw.accountFills, current) :
        matchOkxPositionFunding(environment.id, positionUid, raw.statement, raw.accountFills, current);
      const proof = { ...raw, environment: environment.id, positionUid, observedAt, localHash: fundingHash(current), result };
      const id = fundingHash(proof), payload = JSON.stringify(proof);
      const old = (await tx.execute({ sql: "SELECT payload FROM quant_position_funding_proofs WHERE id=?", args: [id] })).rows[0];
      if (old && old.payload !== payload) throw new Error("仓位资金费凭据冲突");
      if (!old) await tx.execute({ sql: "INSERT INTO quant_position_funding_proofs(id,environment,position_uid,observed_at,payload) VALUES(?,?,?,?,?)",
        args: [id, environment.id, positionUid, observedAt, payload] });
      await tx.execute({ sql: `INSERT INTO quant_position_funding_checks(environment,position_uid,checked_at,proof_id,last_error) VALUES(?,?,?,?,NULL)
        ON CONFLICT(environment,position_uid) DO UPDATE SET checked_at=excluded.checked_at,proof_id=excluded.proof_id,last_error=NULL`,
        args: [environment.id, positionUid, observedAt, id] });
      await tx.commit(); return result;
    } finally { tx.close(); }
  } catch (error) {
    await db.execute({ sql: `INSERT INTO quant_position_funding_checks(environment,position_uid,checked_at,proof_id,last_error) VALUES(?,?,?,NULL,?)
      ON CONFLICT(environment,position_uid) DO UPDATE SET checked_at=excluded.checked_at,proof_id=NULL,last_error=excluded.last_error`,
      args: [environment.id, positionUid, Date.now(), tradingErrorMessage(error)] });
    throw error;
  }
}

async function nextEquityDue(db: Client, environment: string, now: number) {
  const tables = await db.execute(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('tokenized_stock_contract_trades','tokenized_stock_contract_positions')`);
  if (tables.rows.length !== 2) return [];
  const start = new Date(now - 79 * 86400000).toISOString();
  const end = new Date(now - BINANCE_POSITION_FUNDING_DELAY_MS).toISOString();
  return (await db.execute({sql: `SELECT ? || t.position_id AS position_uid
    FROM tokenized_stock_contract_trades t
    JOIN tokenized_stock_contract_positions p ON p.position_id=t.position_id AND p.status='CLOSED' AND p.quantity=0
    LEFT JOIN quant_position_funding_checks c ON c.environment=? AND c.position_uid=? || t.position_id
    WHERE t.type='close' AND t.timestamp BETWEEN ? AND ? AND t.position_id<>''
      AND c.proof_id IS NULL AND COALESCE(c.checked_at,0)<=?
      AND CASE WHEN json_valid(p.metadata_json) THEN json_extract(p.metadata_json,'$.executionEnvironment') END=?
      AND NOT EXISTS (SELECT 1 FROM tokenized_stock_contract_trades x WHERE x.position_id=t.position_id
        AND (x.timestamp NOT BETWEEN ? AND ? OR NOT CASE WHEN json_valid(x.metadata_json)
          THEN COALESCE(json_extract(x.metadata_json,'$.executionEnvironment')=?
            AND json_extract(x.metadata_json,'$.executionMode')=?
            AND json_array_length(x.metadata_json,'$.fills')>0,0) ELSE 0 END))
      AND NOT (COALESCE(c.last_error,'') IN (?,?) AND t.timestamp<=strftime('%Y-%m-%dT%H:%M:%fZ',c.checked_at/1000.0,'unixepoch'))
    ORDER BY COALESCE(c.checked_at,0),t.timestamp DESC LIMIT 1`,
    args: [EQUITY_FUNDING_PREFIX,environment,EQUITY_FUNDING_PREFIX,start,end,now-15*60_000,
      environment,start,end,environment,environment.split(":")[1],...BINANCE_DETERMINISTIC_UNRESOLVABLE_ERRORS],
  })).rows;
}

/** Bounded background work; order/protection scheduling never waits for this reconciliation. */
export async function syncPositionFunding(db: Client, client: FundingClient) {
  const { id: environment, exchange } = quantEnvironment();
  const binance = exchange === "binance";
  const now = Date.now();
  const recoverHistory = async () => {
    if (!client.getContractInfo || !client.getExecutionFills) return;
    await recoverRestingFillHistory(db, {
      getContractInfo: client.getContractInfo.bind(client),
      getExecutionFills: client.getExecutionFills.bind(client),
    }, now);
  };
  if (exchange === "gate") {
    // Gate has execution history but no per-position funding statement.
    await initQuantStorage(db);
    await recoverHistory();
    return;
  }
  if (binance ? !client.getFundingPayments || !client.getFundingRateHistory : !client.getPositionStatements) return;
  await initQuantStorage(db);
  let due = (await db.execute({ sql: `SELECT f.position_uid FROM quant_exchange_fills f
    LEFT JOIN quant_position_funding_checks c ON c.environment=f.environment AND c.position_uid=f.position_uid
    WHERE f.environment=? AND NOT EXISTS (SELECT 1 FROM positions p WHERE p.position_uid=f.position_uid AND CAST(p.quantity AS REAL)<>0)
    GROUP BY f.position_uid HAVING SUM(CASE WHEN f.type='close' THEN 1 ELSE 0 END)>0
    ${binance ? `AND MAX(f.timestamp) BETWEEN ? AND ? AND MAX(c.proof_id) IS NULL
      AND COALESCE(MAX(c.checked_at),0) <= ?
      AND NOT (COALESCE(MAX(c.last_error),'') IN (?,?) AND MAX(f.timestamp) <= COALESCE(MAX(c.checked_at),0))` : ""}
    ORDER BY COALESCE(MAX(c.checked_at),0),MAX(f.timestamp) DESC LIMIT ?`, args: [environment,
      ...(binance ? [
        now - 79 * 86400000,
        now - BINANCE_POSITION_FUNDING_DELAY_MS,
        now - 15 * 60_000,
        client.getPositions ? UNPROVEN_SETTLEMENT : BINANCE_DETERMINISTIC_UNRESOLVABLE_ERRORS[0],
        BINANCE_DETERMINISTIC_UNRESOLVABLE_ERRORS[1],
        1,
      ] : [3])] })).rows;
  // Share Binance's single reconciliation slot. Existing crypto work always takes precedence.
  if (!due.length && getExchangeCapabilities(exchange).supportsTradFiEquityPerp) due = await nextEquityDue(db, environment, now);
  // OKX rotates even verified statements. Run those first so a history
  // inspection failure cannot prevent normal funding reconciliation.
  for (const row of due) {
    try { await reconcilePositionFunding(db, client, String(row.position_uid)); }
    catch (error) { logger.warn(`仓位资金费核验未完成 (${String(row.position_uid)}): ${tradingErrorMessage(error)}`); }
  }
  if (!binance || !due.length) await recoverHistory();
}

/** Read-only display. A failed refresh must not present an older proof as currently verified. */
export async function positionFundingStatus(db: Client, environment: string) {
  if (!/^(okx|binance):/.test(environment)) return { supported: false, positions: [] };
  const rows = (await db.execute({ sql: `SELECT c.*,p.payload,p.id,p.observed_at,p.environment AS proof_environment,p.position_uid AS proof_uid FROM quant_position_funding_checks c
    LEFT JOIN quant_position_funding_proofs p ON p.id=c.proof_id
    WHERE c.environment=? ORDER BY c.checked_at DESC,c.position_uid LIMIT 30`, args: [environment] })).rows;
  const positions = [];
  for (const row of rows) {
    const current = await localFills(db, environment, String(row.position_uid));
    const active = await activePositions(db, String(row.position_uid));
    const evidence = inspectPositionFundingEvidence({ environment, positionUid: String(row.position_uid), observedAt: Date.now(),
      checkpoint: row, proof: row.id ? { id: row.id, payload: row.payload, observed_at: row.observed_at,
        environment: row.proof_environment, position_uid: row.proof_uid } : undefined, fills: current, positions: active });
    if (evidence.verified) positions.push({ status: "verified", checkedAt: row.checked_at, ...evidence.result! });
    else positions.push({ status: "pending", positionUid: String(row.position_uid), contract: String(current[0]?.contract || ""),
      checkedAt: row.checked_at, error: [...evidence.issues, ...evidence.missing].join("；") });
  }
  return { supported: true, positions };
}
