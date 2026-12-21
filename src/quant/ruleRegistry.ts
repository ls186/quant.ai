import { createHash, randomUUID } from "node:crypto";
import { quantDb as db } from "./storage";
import { getQuantResearch, initQuantResearchStorage } from "./researchService";
import { prepareResearchDataset, validateQuantResearch, QUANT_RESEARCH_PROTOCOL } from "./researchReplay";
import { parseQuantRuleProposal, type QuantRuleProposal } from "./researchProposal";
import { validateQuantConfig, type QuantConfig } from "./strategies";
import type { QuantExitRisk } from "./exitPolicy";
import { quantEnvironment } from "./environment";
import { quantSimulationSource as shadowMarketIdentity } from "./simulationExecution";
export { quantSimulationSource as shadowMarketIdentity } from "./simulationExecution";
import { QUANT_RULE_PROFILES, type QuantEntryRules } from "./rules";
import { completeRuleShadow, RULE_SHADOW_POLICY } from "./ruleShadowReport";
import { initialAccountShadowState } from "./ruleShadowProtocol";
import { readPaperAccountConfig } from "./paperAccountMonitor";

export const ruleHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export interface QuantRuleVersion {
  protocol: 1 | 2; researchId: string; symbol: string; timeframe: "1m" | "5m" | "15m";
  proposal: QuantRuleProposal; config: QuantConfig; exitRisk: QuantExitRisk;
  baselineRules: QuantEntryRules;
  datasetHash: string; reportHash: string;
}
let ready: Promise<unknown> | undefined;
export function initRuleRegistry() {
  return ready ||= db.batch([
    `CREATE TABLE IF NOT EXISTS quant_rule_versions(id TEXT PRIMARY KEY,research_id TEXT NOT NULL UNIQUE,
      payload TEXT NOT NULL,created_at INTEGER NOT NULL)`,
    "CREATE TRIGGER IF NOT EXISTS quant_rule_versions_no_update BEFORE UPDATE ON quant_rule_versions BEGIN SELECT RAISE(ABORT,'Rule versions are immutable'); END",
    "CREATE TRIGGER IF NOT EXISTS quant_rule_versions_no_delete BEFORE DELETE ON quant_rule_versions BEGIN SELECT RAISE(ABORT,'Rule versions are immutable'); END",
    `CREATE TABLE IF NOT EXISTS quant_rule_shadow_runs(id TEXT PRIMARY KEY,version_id TEXT NOT NULL,source TEXT NOT NULL,
      status TEXT NOT NULL,started_at INTEGER NOT NULL,ended_at INTEGER,last_tick INTEGER,state_json TEXT NOT NULL,
      report_json TEXT,error TEXT,revision INTEGER NOT NULL DEFAULT 0)`,
    "CREATE UNIQUE INDEX IF NOT EXISTS quant_rule_shadow_active ON quant_rule_shadow_runs(version_id) WHERE status IN ('running','stopping')",
    `CREATE TABLE IF NOT EXISTS quant_rule_shadow_ticks(run_id TEXT NOT NULL,sequence INTEGER NOT NULL,observed_at INTEGER NOT NULL,
      input_hash TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(run_id,sequence))`,
    "CREATE TABLE IF NOT EXISTS quant_rule_shadow_inputs(hash TEXT PRIMARY KEY,payload TEXT NOT NULL)",
    `CREATE TABLE IF NOT EXISTS quant_rule_shadow_trades(run_id TEXT NOT NULL,arm TEXT NOT NULL,entry_bar INTEGER NOT NULL,
      entry_time INTEGER NOT NULL,exit_time INTEGER NOT NULL,pnl REAL NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(run_id,arm,entry_bar))`,
    `CREATE TABLE IF NOT EXISTS quant_rule_audit(id TEXT PRIMARY KEY,version_id TEXT NOT NULL,action TEXT NOT NULL,
      payload TEXT NOT NULL,created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS quant_rule_execution_trials(id TEXT PRIMARY KEY,version_id TEXT NOT NULL,shadow_run_id TEXT NOT NULL,
      environment TEXT NOT NULL,symbol TEXT NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL,config_hash TEXT NOT NULL,
      proof_json TEXT NOT NULL,started_at INTEGER NOT NULL,stopped_at INTEGER)`,
    "CREATE UNIQUE INDEX IF NOT EXISTS quant_rule_execution_slot ON quant_rule_execution_trials(environment,symbol) WHERE status IN ('active','stopped')",
    "CREATE TRIGGER IF NOT EXISTS quant_rule_execution_identity BEFORE UPDATE OF id,version_id,shadow_run_id,environment,symbol,config_hash,proof_json,started_at ON quant_rule_execution_trials BEGIN SELECT RAISE(ABORT,'Rule trial identity is immutable'); END",
    "CREATE TRIGGER IF NOT EXISTS quant_rule_execution_terminal BEFORE UPDATE ON quant_rule_execution_trials WHEN OLD.status='rolled_back' BEGIN SELECT RAISE(ABORT,'Rolled back trials are immutable'); END",
    "CREATE TRIGGER IF NOT EXISTS quant_rule_execution_retain BEFORE DELETE ON quant_rule_execution_trials BEGIN SELECT RAISE(ABORT,'Rule trials must be retained'); END",
    "CREATE TABLE IF NOT EXISTS quant_rule_execution_reports(id TEXT PRIMARY KEY,trial_id TEXT NOT NULL,payload TEXT NOT NULL,created_at INTEGER NOT NULL)",
    "CREATE INDEX IF NOT EXISTS quant_execution_reports_latest ON quant_rule_execution_reports(trial_id,created_at DESC)",
    "CREATE TRIGGER IF NOT EXISTS quant_execution_reports_no_update BEFORE UPDATE ON quant_rule_execution_reports BEGIN SELECT RAISE(ABORT,'Execution reports are immutable'); END",
    "CREATE TRIGGER IF NOT EXISTS quant_execution_reports_no_delete BEFORE DELETE ON quant_rule_execution_reports BEGIN SELECT RAISE(ABORT,'Execution reports must be retained'); END",
    `CREATE TABLE IF NOT EXISTS quant_rule_shadow_verifications(run_id TEXT NOT NULL,protocol INTEGER NOT NULL,
      payload TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(run_id,protocol))`,
    ...["quant_rule_shadow_inputs","quant_rule_shadow_ticks","quant_rule_shadow_trades","quant_rule_audit","quant_rule_shadow_verifications"].flatMap(table=>[
      `CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'Shadow evidence is immutable'); END`,
      `CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'Shadow evidence must be retained'); END`,
    ]),
    "CREATE TRIGGER IF NOT EXISTS quant_rule_shadow_completed_immutable BEFORE UPDATE ON quant_rule_shadow_runs WHEN OLD.status='completed' BEGIN SELECT RAISE(ABORT,'Completed shadow runs are immutable'); END",
    "CREATE TRIGGER IF NOT EXISTS quant_rule_shadow_identity_immutable BEFORE UPDATE OF id,version_id,source,started_at ON quant_rule_shadow_runs BEGIN SELECT RAISE(ABORT,'Shadow identity is immutable'); END",
    "CREATE TRIGGER IF NOT EXISTS quant_rule_shadow_runs_no_delete BEFORE DELETE ON quant_rule_shadow_runs BEGIN SELECT RAISE(ABORT,'Shadow runs must be retained'); END",
    ...["quant_rule_shadow_ticks","quant_rule_shadow_trades"].map(table=>
      `CREATE TRIGGER IF NOT EXISTS ${table}_closed BEFORE INSERT ON ${table} WHEN NOT EXISTS(SELECT 1 FROM quant_rule_shadow_runs WHERE id=NEW.run_id AND status IN ('running','stopping')) BEGIN SELECT RAISE(ABORT,'Shadow run is not active'); END`),
    // Cover every uniqueness constraint, including partial active-slot indexes and explicit rowid replacement.
    ...[
      ["quant_rule_versions","id=NEW.id OR research_id=NEW.research_id"],
      ["quant_rule_shadow_runs","id=NEW.id OR (version_id=NEW.version_id AND status IN ('running','stopping') AND NEW.status IN ('running','stopping'))"],
      ["quant_rule_shadow_inputs","hash=NEW.hash"],
      ["quant_rule_shadow_ticks","run_id=NEW.run_id AND sequence=NEW.sequence"],
      ["quant_rule_shadow_trades","run_id=NEW.run_id AND arm=NEW.arm AND entry_bar=NEW.entry_bar"],
      ["quant_rule_audit","id=NEW.id"],
      ["quant_rule_shadow_verifications","run_id=NEW.run_id AND protocol=NEW.protocol"],
      ["quant_rule_execution_trials","id=NEW.id OR (environment=NEW.environment AND symbol=NEW.symbol AND status IN ('active','stopped') AND NEW.status IN ('active','stopped'))"],
      ["quant_rule_execution_reports","id=NEW.id"],
    ].map(([table,conflict])=>`CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
      WHEN EXISTS (SELECT 1 FROM ${table} WHERE (${conflict}) OR rowid=NEW.rowid)
      BEGIN SELECT RAISE(ABORT,'Rule evidence is immutable'); END`),
    ...["quant_rule_shadow_runs","quant_rule_execution_trials"].map(table=>
      `CREATE TRIGGER IF NOT EXISTS ${table}_rowid BEFORE UPDATE ON ${table} WHEN NEW.rowid IS NOT OLD.rowid
       BEGIN SELECT RAISE(ABORT,'Rule evidence identity is immutable'); END`),
    `CREATE TRIGGER IF NOT EXISTS quant_rule_shadow_slot_no_replace BEFORE UPDATE ON quant_rule_shadow_runs
      WHEN NEW.status IN ('running','stopping') AND EXISTS(SELECT 1 FROM quant_rule_shadow_runs WHERE id<>OLD.id AND version_id=NEW.version_id AND status IN ('running','stopping'))
      BEGIN SELECT RAISE(ABORT,'Active shadow identity is immutable'); END`,
    `CREATE TRIGGER IF NOT EXISTS quant_rule_execution_slot_no_replace BEFORE UPDATE ON quant_rule_execution_trials
      WHEN NEW.status IN ('active','stopped') AND EXISTS(SELECT 1 FROM quant_rule_execution_trials WHERE id<>OLD.id AND environment=NEW.environment AND symbol=NEW.symbol AND status IN ('active','stopped'))
      BEGIN SELECT RAISE(ABORT,'Active trial identity is immutable'); END`,
  ],"write").catch(error=>{ready=undefined;throw error;});
}
export async function loadRuleVersion(id: string): Promise<QuantRuleVersion> {
  await initRuleRegistry();
  const row=(await db.execute({sql:"SELECT payload FROM quant_rule_versions WHERE id=?",args:[id]})).rows[0];
  if(!row)throw new Error("规则版本不存在");
  const value=JSON.parse(String(row.payload));
  if(![1,2].includes(value.protocol)||id!==`qrv_${ruleHash(value)}`)throw new Error("规则版本完整性校验失败");
  return value;
}
export async function registerRuleVersion(researchId: string) {
  await initRuleRegistry();await initQuantResearchStorage();
  const existing=(await db.execute({sql:"SELECT id FROM quant_rule_versions WHERE research_id=?",args:[researchId]})).rows[0];
  if(existing){if((await loadRuleVersion(String(existing.id))).researchId!==researchId)throw new Error("规则版本与研究归属不一致");return {id:String(existing.id)};}
  const research=await getQuantResearch(researchId);
  if(!research||research.status!=="completed"||research.snapshot.protocol!==QUANT_RESEARCH_PROTOCOL||research.report?.protocol!==QUANT_RESEARCH_PROTOCOL)
    throw new Error("只能注册当前协议下已完成验证的研究");
  const {snapshot}=research;
  if (!snapshot.exitRisk || !Number.isFinite(snapshot.exitRisk.extremeRoiPercent) || snapshot.exitRisk.extremeRoiPercent >= 0 ||
      !Number.isFinite(snapshot.exitRisk.maxHoldingHours) || snapshot.exitRisk.maxHoldingHours <= 0)
    throw new Error("研究缺少有效的冻结退出风险配置");
  const config=validateQuantConfig(snapshot.config),proposal=parseQuantRuleProposal(JSON.stringify(research.proposal),config.strategies);
  const data=prepareResearchDataset(snapshot.data.candles,config.timeframe,snapshot.data.candles.at(-1).timestamp+snapshot.data.duration,snapshot.data.funding,snapshot.data.instrument);
  if (!data.funding || data.funding.contract!==`${research.symbol}_USDT` || data.funding.source!==snapshot.fundingSource)
    throw new Error("研究资金费证据缺失或币种/来源不一致");
  if (!data.instrument || data.instrument.contract !== `${research.symbol}_USDT` || data.instrument.source !== snapshot.fundingSource)
    throw new Error("研究缺少一致的冻结合约数量约束");
  if(data.hash!==research.datasetHash||ruleHash({protocol:QUANT_RESEARCH_PROTOCOL,proposal})!==research.proposalHash)
    throw new Error("研究数据或提案指纹不一致");
  const reserved=(await db.execute({sql:"SELECT * FROM quant_research_windows WHERE research_id=?",args:[researchId]})).rows[0];
  if(!reserved||reserved.symbol!==research.symbol||Number(reserved.validation_from)!==data.candles[data.splitIndex].timestamp||
    Number(reserved.source_from)!==data.candles[0].timestamp||Number(reserved.source_through)!==data.candles.at(-1)!.timestamp+data.duration)
    throw new Error("研究缺少一致的数据使用登记");
  // Recompute from the stored proposal and risk snapshot; a displayed summary is not registration authority.
  const verified=await validateQuantResearch(data,config,proposal,snapshot.dataUse,snapshot.exitRisk);
  if(verified.conclusion!=="needs_shadow_validation"||ruleHash(verified)!==ruleHash(research.report))throw new Error("研究未通过独立留出与分段验证，或验证记录不一致");
  const version:QuantRuleVersion={protocol:2,researchId,symbol:String(research.symbol),timeframe:config.timeframe,
    proposal,config,exitRisk:snapshot.exitRisk,baselineRules:QUANT_RULE_PROFILES.standard,datasetHash:data.hash,reportHash:ruleHash(verified)};
  const id=`qrv_${ruleHash(version)}`;
  await db.batch([
    {sql:"INSERT INTO quant_rule_versions(id,research_id,payload,created_at) SELECT ?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM quant_rule_versions WHERE id=? OR research_id=?)",args:[id,researchId,JSON.stringify(version),Date.now(),id,researchId]},
    {sql:"INSERT INTO quant_rule_audit(id,version_id,action,payload,created_at) SELECT ?,?,'registered',?,? WHERE changes()=1",
      args:[randomUUID(),id,JSON.stringify({researchId,reportHash:version.reportHash}),Date.now()]},
  ],"write");
  await loadRuleVersion(id);return {id};
}
export async function startRuleShadow(versionId: string) {
  const version=await loadRuleVersion(versionId);
  validateQuantConfig(version.config);
  const id=randomUUID(),now=Date.now();
  const tx=await db.transaction("write");
  try {
    if(Number((await tx.execute("SELECT COUNT(*) AS n FROM quant_rule_shadow_runs WHERE status IN ('running','stopping')")).rows[0].n)>=5)
      throw new Error("最多同时运行五个规则影子试验");
    const source=shadowMarketIdentity(),config=await readPaperAccountConfig(tx);
    const accountInitialization={source,contract:`${version.symbol}_USDT`,startedAt:now,
      initialEquity:Number(process.env.QUANT_SHADOW_INITIAL_EQUITY??process.env.INITIAL_BALANCE??1000),policy:config.policy};
    const state=initialAccountShadowState(accountInitialization);
    await tx.execute({sql:"INSERT INTO quant_rule_shadow_runs(id,version_id,source,status,started_at,state_json) VALUES(?,?,?,'running',?,?)",
      args:[id,versionId,source,now,JSON.stringify(state)]});
    await tx.execute({sql:"INSERT INTO quant_rule_audit VALUES(?,?,'shadow_started',?,?)",args:[`shadow-start:${id}`,versionId,JSON.stringify({runId:id,protocol:5,accountInitialization}),now]});
    await tx.commit();
  }finally{tx.close();}
  return {id,status:"running"};
}
export async function stopRuleShadow(id: string) {
  await initRuleRegistry();
  const tx=await db.transaction("write");
  let status="stopping";
  try {
    const result=await tx.execute({sql:"UPDATE quant_rule_shadow_runs SET status='stopping',revision=revision+1 WHERE id=? AND status='running' RETURNING *",args:[id]});
    if(!result.rows.length)throw new Error("影子试验不存在或已停止");
    const run=result.rows[0],state=JSON.parse(String(run.state_json)),now=Date.now();
    await tx.execute({sql:"INSERT INTO quant_rule_audit VALUES(?,?,'shadow_stop_requested',?,?)",
      args:[randomUUID(),run.version_id,JSON.stringify({runId:id,revision:Number(run.revision)}),now]});
    if(state.candidate&&state.baseline&&!state.candidate.position&&!state.baseline.position) {
      if(now-Number(run.last_tick||run.started_at)>RULE_SHADOW_POLICY.maximumGapMs)state.gaps++;
      await tx.execute({sql:"UPDATE quant_rule_shadow_runs SET state_json=? WHERE id=?",args:[JSON.stringify(state),id]});
      await completeRuleShadow(tx,{id,version_id:run.version_id,started_at:run.started_at},state,now);
      status="completed";
    }
    await tx.commit();
  } finally {tx.close();}
  return {id,status};
}
export async function listRuleVersions() {
  await initRuleRegistry();
  const versions=await db.execute({sql:`SELECT v.* FROM quant_rule_versions v ORDER BY
    (EXISTS(SELECT 1 FROM quant_rule_shadow_runs r WHERE r.version_id=v.id AND r.status IN ('running','stopping')) OR
     EXISTS(SELECT 1 FROM quant_rule_execution_trials t WHERE t.version_id=v.id AND t.environment=? AND t.status IN ('active','stopped')))
     DESC,created_at DESC LIMIT 50`,args:[quantEnvironment().id]});
  // Cover each visible version before older attempts from a busy version consume the window.
  const runs=versions.rows.length?await db.execute({sql:`WITH ranked AS (
      SELECT id,status,started_at,ROW_NUMBER() OVER (PARTITION BY version_id
        ORDER BY (status IN ('running','stopping')) DESC,started_at DESC,id DESC) AS version_rank
      FROM quant_rule_shadow_runs WHERE version_id IN (${versions.rows.map(()=>"?").join(",")})
    ), visible AS (
      SELECT * FROM ranked ORDER BY (status IN ('running','stopping')) DESC,version_rank,started_at DESC,id DESC LIMIT 100
    ) SELECT r.id,r.version_id,r.source,r.status,r.started_at,r.ended_at,r.last_tick,r.error,
      json_remove(r.state_json,'$.accounts.candidate.positions','$.accounts.baseline.positions',
        '$.accounts.candidate.funding','$.accounts.baseline.funding','$.accountSummary.candidate.cashFlows','$.accountSummary.baseline.cashFlows',
        '$.candidate.position.exitLifecycle.legs','$.baseline.position.exitLifecycle.legs') AS state_json,
      json_remove(r.report_json,'$.accounts.candidate.cashFlows','$.accounts.baseline.cashFlows') AS report_json
    FROM visible v JOIN quant_rule_shadow_runs r ON r.id=v.id
    ORDER BY (v.status IN ('running','stopping')) DESC,v.version_rank,v.started_at DESC,v.id DESC`,args:versions.rows.map(v=>v.id)}):{rows:[]};
  const proofs=runs.rows.length?await db.execute({sql:`SELECT run_id,
    json_remove(payload,'$.fundingSnapshot','$.fundingAudit.outcomes','$.accountAudit.final.candidate.cashFlows','$.accountAudit.final.baseline.cashFlows') AS payload
    FROM quant_rule_shadow_verifications WHERE protocol IN (3,4,5) AND run_id IN (${runs.rows.map(()=>"?").join(",")}) ORDER BY protocol`,args:runs.rows.map(r=>r.id)}):{rows:[]};
  const proofMap=new Map(proofs.rows.map(p=>{
    const {fundingSnapshot,...proof}=JSON.parse(String(p.payload));
    if(proof.fundingAudit){const {outcomes,...summary}=proof.fundingAudit;proof.fundingAudit=summary;}
    return [String(p.run_id),proof];
  }));
  return versions.rows.map(row=>({id:row.id,createdAt:row.created_at,...JSON.parse(String(row.payload)),
    runs:runs.rows.filter(r=>r.version_id===row.id).map(r=>({id:r.id,status:r.status,source:r.source,startedAt:r.started_at,endedAt:r.ended_at,
      lastTick:r.last_tick,error:r.error,stateSummaryOnly:true,state:JSON.parse(String(r.state_json)),report:r.report_json?JSON.parse(String(r.report_json)):null,
      verification:proofMap.get(String(r.id))||null}))}));
}
