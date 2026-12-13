import { createClient, type Client } from '../database/runtimeClient';
import { identityHash } from './experimentIdentity';

export type EvidenceStatus = 'new_holdout' | 'observed_recheck' | 'exposure_unknown' | 'research_only' | 'legacy_unknown';
export interface HoldoutEvidence { status: EvidenceStatus; experimentId: string; reason: string }

/** Additive tables; the ledger has no cascade to deletable display reports. */
export async function ensureExperimentTables(db: Client): Promise<void> {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS backtest_experiments (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, config_json TEXT NOT NULL, input_json TEXT, input_hash TEXT, result_json TEXT)`,
    `CREATE TABLE IF NOT EXISTS backtest_holdout_uses (experiment_id TEXT PRIMARY KEY, scope TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL, proposal_hash TEXT NOT NULL, state TEXT NOT NULL, evidence TEXT NOT NULL, result_json TEXT, created_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS idx_backtest_holdout_scope ON backtest_holdout_uses(scope, start_ms, end_ms)`,
    `CREATE TABLE IF NOT EXISTS backtest_schema_meta (key TEXT PRIMARY KEY)`,
    `CREATE TABLE IF NOT EXISTS backtest_protocols (experiment_id TEXT PRIMARY KEY, protocol_json TEXT NOT NULL, protocol_hash TEXT NOT NULL)`,
  ]);
  await migrateResearchExposure(db);
  if ((await db.execute("SELECT key FROM backtest_schema_meta WHERE key='legacy_holdouts_v1'")).rows.length) return;
  const tx = await db.transaction('write');
  try {
    if (!(await tx.execute("SELECT key FROM backtest_schema_meta WHERE key='legacy_holdouts_v1'")).rows.length) {
      if ((await tx.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='intelligent_backtest_runs'")).rows.length) {
        const rows = (await tx.execute('SELECT id,symbol,result_json FROM intelligent_backtest_runs')).rows;
        for (const row of rows) {
          let result: any;
          try { result = JSON.parse(String(row.result_json)); } catch { result = {}; }
          if (result.manifest?.schemaVersion || result.selected?.validationStatus === 'research_only') continue;
          const start = Date.parse(result.validationProtocol?.holdoutStartTime || result.oosValidation?.oosStartTime || '');
          const last = Date.parse(result.validationProtocol?.holdoutEndTime || '');
          const interval = Number(result.manifest?.settings?.timeframeMinutes || 0) * 60000;
          const known = Number.isFinite(start) && Number.isFinite(last) && interval > 0 && last + interval > start;
          const id = `legacy:${row.id}`;
          await tx.execute({ sql: 'INSERT OR IGNORE INTO backtest_holdout_uses VALUES(?,?,?,?,?,?,?,?,?)', args: [id, String(row.symbol).replace(/[^a-z0-9]/gi, '').toUpperCase(), known ? start : 0, known ? last + interval : 8640000000000000, 'unknown', 'legacy_unknown', JSON.stringify({ status: 'legacy_unknown', experimentId: id, reason: '升级前已存在历史报告，观察范围无法完全证明' }), null, new Date().toISOString()] });
        }
      }
      await tx.execute("INSERT INTO backtest_schema_meta VALUES('legacy_holdouts_v1')");
    }
    await tx.commit();
  } catch (error) { await tx.rollback(); throw error; } finally { tx.close(); }
}

/** Earlier v2 experiments saved their inputs but did not register training/research observation. */
async function migrateResearchExposure(db: Client): Promise<void> {
  const marker = 'research_exposure_v1';
  if ((await db.execute({sql:'SELECT key FROM backtest_schema_meta WHERE key=?',args:[marker]})).rows.length) return;
  const tx = await db.transaction('write');
  try {
    if (!(await tx.execute({sql:'SELECT key FROM backtest_schema_meta WHERE key=?',args:[marker]})).rows.length) {
      const rows = (await tx.execute('SELECT id,input_json,result_json FROM backtest_experiments WHERE input_json IS NOT NULL')).rows;
      for (const row of rows) {
        let input:any, result:any;
        try { input=JSON.parse(String(row.input_json)); result=row.result_json?JSON.parse(String(row.result_json)):null; } catch { continue; }
        const candles=input.candles;
        if(!Array.isArray(candles)||!candles.length||typeof input.symbol!=='string') continue;
        const development = result?.validationProtocol?.developmentCandles;
        const known = input.oosValidation===false ? !!result : Number.isInteger(development)&&development>0&&development<candles.length;
        const start=Number(candles[0].timestamp), end=known&&input.oosValidation!==false?Number(candles[development].timestamp):Number(candles.at(-1).timestamp)+Number(input.timeframeMinutes)*60000;
        if(![start,end].every(Number.isFinite)||end<=start) continue;
        const evidence:HoldoutEvidence={experimentId:String(row.id),status:known?'research_only':'exposure_unknown',reason:'升级前已保存的开发／研究输入；不追认未观察资格'};
        await tx.execute({sql:'INSERT OR IGNORE INTO backtest_holdout_uses VALUES(?,?,?,?,?,?,?,?,?)',args:[`prior-research:${row.id}`,input.symbol.replace(/[^a-z0-9]/gi,'').toUpperCase(),start,end,'historical-research',known?'observed':'exposure_unknown',JSON.stringify(evidence),JSON.stringify({kind:'research_exposure_migration'}),new Date().toISOString()]});
      }
      await tx.execute({sql:'INSERT INTO backtest_schema_meta VALUES(?)',args:[marker]});
    }
    await tx.commit();
  } catch(error) { await tx.rollback(); throw error; } finally { tx.close(); }
}

export function experimentDb(): Client {
  return createClient({ url: process.env.DATABASE_URL || 'file:./.voltagent/trading.db' });
}

/** Training/research is observation too. Register before exposing data; failed work never erases exposure. */
export async function observeResearchInterval(experimentId: string, symbol: string, start: number, end: number, stage: 'research' | 'development'): Promise<void> {
  if (![start,end].every(Number.isFinite) || end <= start) throw new Error('研究观察区间无效');
  const db = experimentDb();
  try {
    await ensureExperimentTables(db);
    const id = `${stage}:${experimentId}`, scope = symbol.replace(/[^a-z0-9]/gi, '').toUpperCase();
    const hash = identityHash({ stage, experimentId });
    const evidence: HoldoutEvidence = { experimentId, status: 'research_only', reason: '该区间已用于开发选参或研究，后续不能作为未观察留出' };
    await db.execute({ sql: 'INSERT OR IGNORE INTO backtest_holdout_uses VALUES(?,?,?,?,?,?,?,?,?)', args: [id,scope,start,end,hash,'observed',JSON.stringify(evidence),JSON.stringify({kind:'research_exposure'}),new Date().toISOString()] });
    const row = (await db.execute({ sql: 'SELECT scope,start_ms,end_ms,proposal_hash FROM backtest_holdout_uses WHERE experiment_id=?', args: [id] })).rows[0];
    if(row.scope!==scope||Number(row.start_ms)!==start||Number(row.end_ms)!==end||row.proposal_hash!==hash) throw new Error('研究观察区间不可覆盖，请创建新实验');
  } finally { db.close(); }
}

/** Lock boundaries before search without claiming that the holdout has been observed. */
export async function registerBacktestProtocol(id: string, protocol: unknown): Promise<void> {
  const db = experimentDb();
  try {
    await ensureExperimentTables(db);
    const hash = identityHash(protocol);
    await db.execute({ sql: 'INSERT OR IGNORE INTO backtest_protocols VALUES(?,?,?)', args: [id, JSON.stringify(protocol), hash] });
    const row = (await db.execute({ sql: 'SELECT protocol_hash FROM backtest_protocols WHERE experiment_id=?', args: [id] })).rows[0];
    if (row.protocol_hash !== hash) throw new Error('实验验证协议不可覆盖');
  } finally { db.close(); }
}

export async function persistExperimentConfig(id: string, config: unknown): Promise<void> {
  const db = experimentDb();
  try {
    await ensureExperimentTables(db);
    const json = JSON.stringify(config);
    await db.execute({ sql: 'INSERT OR IGNORE INTO backtest_experiments(id,created_at,config_json) VALUES(?,?,?)', args: [id, new Date().toISOString(), json] });
    const row = (await db.execute({ sql: 'SELECT config_json FROM backtest_experiments WHERE id=?', args: [id] })).rows[0];
    if (identityHash(JSON.parse(String(row.config_json))) !== identityHash(config)) throw new Error('实验配置不可覆盖，请创建新实验');
  } finally { db.close(); }
}

export async function readExperiment(id: string): Promise<{ config: any; input: any; result: any } | null> {
  const db = experimentDb();
  try {
    await ensureExperimentTables(db);
    const row = (await db.execute({ sql: 'SELECT * FROM backtest_experiments WHERE id=?', args: [id] })).rows[0];
    if (!row) return null;
    const input = row.input_json ? JSON.parse(String(row.input_json)) : null;
    if (input && identityHash(input) !== row.input_hash) throw new Error('实验行情快照校验失败');
    return { config: JSON.parse(String(row.config_json)), input, result: row.result_json ? JSON.parse(String(row.result_json)) : null };
  } finally { db.close(); }
}

export async function persistExperimentInput(id: string, input: unknown): Promise<void> {
  const db = experimentDb();
  try {
    await ensureExperimentTables(db);
    await db.execute({ sql: 'UPDATE backtest_experiments SET input_json=?,input_hash=? WHERE id=? AND input_json IS NULL', args: [JSON.stringify(input), identityHash(input), id] });
    const row = (await db.execute({ sql: 'SELECT input_hash FROM backtest_experiments WHERE id=?', args: [id] })).rows[0];
    if (!row || row.input_hash !== identityHash(input)) throw new Error('实验数据不可覆盖，请创建新实验');
  } finally { db.close(); }
}

export async function completeExperiment(id: string, result: unknown): Promise<void> {
  const db = experimentDb();
  try {
    const json = JSON.stringify(result);
    await db.execute({ sql: 'UPDATE backtest_experiments SET result_json=? WHERE id=? AND result_json IS NULL', args: [json, id] });
    const row = (await db.execute({ sql: 'SELECT result_json FROM backtest_experiments WHERE id=?', args: [id] })).rows[0];
    if (!row) throw new Error('实验不存在');
    const previous = JSON.parse(String(row.result_json));
    const next = JSON.parse(json);
    const withoutRunId = ({ runId: _runId, ...value }: any) => value;
    if (identityHash(withoutRunId(previous)) !== identityHash(withoutRunId(next)) || (previous.runId && previous.runId !== next.runId)) throw new Error('已完成实验结果不可覆盖');
    // Scheduler may attach the display report ID after the engine stores its immutable result.
    if (!previous.runId && next.runId) await db.execute({ sql: 'UPDATE backtest_experiments SET result_json=? WHERE id=? AND result_json=?', args: [json, id, String(row.result_json)] });
  }
  finally { db.close(); }
}

export async function reserveHoldout(db: Client, input: { experimentId: string; scope: string; start: number; end: number; proposal: unknown }): Promise<{ evidence: HoldoutEvidence; cached?: any }> {
  if (!Number.isSafeInteger(input.start) || !Number.isSafeInteger(input.end) || input.start >= input.end) throw new Error('留出时间边界无效');
  await ensureExperimentTables(db);
  const tx = await db.transaction('write');
  try {
    const hash = identityHash(input.proposal);
    const existing = (await tx.execute({ sql: 'SELECT * FROM backtest_holdout_uses WHERE experiment_id=?', args: [input.experimentId] })).rows[0];
    if (existing) {
      if (existing.scope !== input.scope || Number(existing.start_ms) !== input.start || Number(existing.end_ms) !== input.end || existing.proposal_hash !== hash) throw new Error('实验已锁定其他留出协议或方案');
      if (!existing.result_json) throw new Error('留出评估已开始但结果未知，禁止自动重新揭盲；请创建复核实验');
      await tx.commit();
      return { evidence: JSON.parse(String(existing.evidence)), cached: JSON.parse(String(existing.result_json)) };
    }
    const overlaps = (await tx.execute({ sql: 'SELECT state FROM backtest_holdout_uses WHERE scope=? AND start_ms<? AND end_ms>?', args: [input.scope, input.end, input.start] })).rows;
    const status: EvidenceStatus = overlaps.some(row => row.state !== 'observed') ? 'exposure_unknown' : overlaps.length ? 'observed_recheck' : 'new_holdout';
    const evidence: HoldoutEvidence = { experimentId: input.experimentId, status, reason: status === 'new_holdout' ? '系统内首次登记该留出区间，不证明外部从未观察' : '该区间与既有评估重叠，仅可作为复核证据' };
    await tx.execute({ sql: 'INSERT INTO backtest_holdout_uses VALUES(?,?,?,?,?,?,?,?,?)', args: [input.experimentId, input.scope, input.start, input.end, hash, 'evaluation_started', JSON.stringify(evidence), null, new Date().toISOString()] });
    await tx.commit();
    return { evidence };
  } catch (error) { await tx.rollback(); throw error; } finally { tx.close(); }
}

export async function finishHoldout(db: Client, id: string, result: unknown): Promise<void> {
  await db.execute({ sql: "UPDATE backtest_holdout_uses SET state='observed',result_json=? WHERE experiment_id=? AND state='evaluation_started'", args: [JSON.stringify(result), id] });
}

export function evidenceBlockReason(result: { manifest?: { schemaVersion?: number }; evidence?: HoldoutEvidence }): string | null {
  if (!result.manifest?.schemaVersion) return null; // Historical compatibility; never invent first-use evidence.
  return result.evidence?.status === 'new_holdout' ? null : `验证证据不满足普通应用条件：${result.evidence?.status || 'legacy_unknown'}`;
}
