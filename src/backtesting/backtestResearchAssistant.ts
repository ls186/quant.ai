import { selectionRequestBody, selectionResponseText } from '../quant/aiCompletion';
import { generateText } from 'ai';
import { createOpenAIClient, readRuntimeLlmConfig } from '../agents/llmConfig';
import { backtestResearchPrompt, BACKTEST_RESEARCH_PROMPT_VERSION } from '../agents/backtestResearchPrompt';
import { experimentDb } from './experimentStore';
import { identityHash } from './experimentIdentity';
import { getBacktestEnv } from './configSnapshot';
import type { BacktestInput, BacktestMetrics, BacktestProposal, BacktestStrategySpec } from './intelligentBacktest';
import { freezeStressPolicy } from './executionModels/stressReport';

export type ResearchScope = 'development' | 'research' | 'holdout_explanation';
export function researchProtocol(input: BacktestInput) {
  return { parentExperimentId: input.parentExperimentId || null, datasetHash: identityHash(input.candles),
    feeRate: input.feeRate, slippagePercent: getBacktestEnv('INTELLIGENT_BACKTEST_SLIPPAGE_PERCENT') || getBacktestEnv('BACKTEST_SLIPPAGE_PERCENT') || '0.18',
    stressPolicy: input.stressPolicy || freezeStressPolicy(), selection: 'deterministic_rank_no_model_judge',
    candidateEvaluationBudget: researchBudget().maxCandidates, stop: 'no_expansion_no_test_feedback' };
}
export interface ResearchFinding { finding: string; evidence: Array<{ field: string; value: number }>; hypothesis: string; counterEvidence: string; nextExperiment: string }
export interface ResearchAudit {
  id: string; experimentId: string; kind: 'diagnosis' | 'candidates'; scope: ResearchScope;
  inputHash: string; promptVersion: string; model: string; status: 'running' | 'validated' | 'fallback' | 'interrupted';
  budget: ReturnType<typeof researchBudget>; rawResponse?: string; validationErrors: string[];
  findings?: ResearchFinding[]; accepted?: BacktestStrategySpec[]; rejected?: Array<{ index: number; reason: string }>;
  usage?: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null };
  scannerPlans?: number[][];
  cached?: boolean; elapsedMs?: number;
  providerModel?: string; rawResponseHash?: string; rawResponseLength?: number; rawResponseTruncated?: boolean;
}
function bounded(key: string, fallback: number, min: number, max: number) {
  const value = Number(getBacktestEnv(key) ?? fallback);
  if (!Number.isFinite(value) || value < min || value > max) throw new Error(`${key} 超出研究预算范围`);
  return value;
}
export function researchBudget() {
  return Object.freeze({ maxCalls: 1, maxCandidates: Math.floor(bounded('BACKTEST_RESEARCH_MAX_CANDIDATES', 3, 1, 6)),
    maxOutputTokens: Math.floor(bounded('BACKTEST_RESEARCH_MAX_TOKENS', 1800, 128, 4000)), maxInputBytes: 48000,
    timeoutMs: bounded('BACKTEST_RESEARCH_TIMEOUT_MS', 12000, 10, 60000), temperature: 0,
    stopRule: 'one_call_no_retry_no_test_feedback', costBudget: 'token_cap_no_price_assumption' });
}
/** Explicit numerical allowlist: never flatten result/oos/walk-forward or arbitrary context. */
export function developmentEvidence(metrics: BacktestMetrics, proposal?: BacktestProposal, candidates: BacktestProposal[] = []): Record<string, number> {
  const evidence: Record<string, number> = {};
  const add = (key: string, value: unknown) => { if (typeof value === 'number' && Number.isFinite(value)) evidence[key] = value; };
  for (const key of ['trades','wins','losses','expectancyPct','profitFactor','maxDrawdownPct','avgFeeCostPct','avgFundingCostPct','avgSlippageCostPct','netAccountReturnPct'] as const) add(`metrics.${key}`, metrics[key]);
  for (const [key, value] of Object.entries(metrics.signalFunnel || {})) add(`funnel.${key}`, value);
  for (const [key, value] of Object.entries(metrics.signalFunnel?.scoring || {})) add(`scoring.${key}`, value);
  for (const [key, value] of Object.entries(metrics.scoreBreakdown?.components || {})) add(`score.${key}`, value);
  for (const [filter, values] of Object.entries(metrics.signalFunnel?.filters || {})) for (const key of ['evaluated','matched','scoreSum'] as const) add(`filters.${filter}.${key}`, values[key]);
  for (const filter of proposal?.filters || []) {
    add(`threshold.${filter.id}.weight`, filter.weight);
    for (const [key,value] of Object.entries(filter.params)) {
      add(`threshold.${filter.id}.${key}`, value);
      const distribution = candidates.map(p=>p.filters.find(f=>f.id===filter.id)?.params[key]).filter(v=>typeof v==='number'&&Number.isFinite(v));
      if (distribution.length) { add(`distribution.${filter.id}.${key}.min`,Math.min(...distribution)); add(`distribution.${filter.id}.${key}.max`,Math.max(...distribution)); }
    }
  }
  return evidence;
}
function keysOnly(value: any, keys: string[]): boolean { return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key)); }
export function validateFindings(raw: unknown, evidence: Record<string, number>): ResearchFinding[] {
  if (!keysOnly(raw, ['findings']) || !Array.isArray((raw as any).findings) || (raw as any).findings.length > 6) throw new Error('诊断结构无效');
  return (raw as any).findings.map((item: any) => {
    if (!keysOnly(item, ['finding','evidence','hypothesis','counterEvidence','nextExperiment'])) throw new Error('诊断存在未知字段');
    for (const key of ['finding','hypothesis','counterEvidence','nextExperiment']) {
      if (typeof item[key] !== 'string' || !item[key].trim() || item[key].length > 600 || /[\p{N}零一二三四五六七八九十百千万亿两]/u.test(item[key])) throw new Error('文字中的数值未引用，或文字无效');
    }
    if (!Array.isArray(item.evidence) || !item.evidence.length || item.evidence.length > 8) throw new Error('缺少可核验引用');
    for (const ref of item.evidence) if (!keysOnly(ref, ['field','value']) || typeof ref.field !== 'string' || !Object.hasOwn(evidence, ref.field) || !Number.isFinite(ref.value) || ref.value !== evidence[ref.field]) throw new Error('证据引用不存在或数值不一致');
    return item;
  });
}
function fallbackFindings(evidence: Record<string, number>): ResearchFinding[] {
  const field = Object.hasOwn(evidence, 'metrics.trades') ? 'metrics.trades' : Object.keys(evidence)[0];
  return field ? [{ finding: '规则诊断：请先核对样本与成本证据', evidence: [{ field, value: evidence[field] }], hypothesis: '收益可能受样本和成本假设影响', counterEvidence: '独立新增行情可能推翻当前假设', nextExperiment: '冻结条件后使用新增未观察行情复核' }] : [];
}
/** Exact template matching prevents arbitrary filter names, params, code or runtime keys. */
export function validateResearchCandidates(raw: unknown, templates: BacktestStrategySpec[], max: number) {
  if (!keysOnly(raw, ['candidates']) || !Array.isArray((raw as any).candidates)) throw new Error('候选 schema 无效');
  const accepted: BacktestStrategySpec[] = [], rejected: Array<{ index: number; reason: string }> = [];
  const candidates = (raw as any).candidates;
  if (candidates.length > max) return { accepted, rejected: candidates.map((_: unknown, index: number) => ({ index, reason: '候选总量超预算，整批拒绝' })) };
  candidates.forEach((spec: any, index: number) => {
    try {
      if (!keysOnly(spec, ['name','family','style','timeframeMinutes','horizonBars','horizonMinutes','entryRules','riskRules']) || typeof spec.name !== 'string' || !/^[a-zA-Z0-9._-]{1,64}$/.test(spec.name) || !Array.isArray(spec.entryRules) || !keysOnly(spec.riskRules, ['minSignalGrade','maxLeverage','maxPositionPercent'])) throw new Error('非法字段、代码或名称');
      const template = templates.find(t => {
        if (t.family !== spec.family || t.style !== spec.style || t.timeframeMinutes !== spec.timeframeMinutes || t.horizonBars !== spec.horizonBars || t.horizonMinutes !== spec.horizonMinutes || t.entryRules.length !== spec.entryRules.length) return false;
        return spec.entryRules.every((rule: any, i: number) => keysOnly(rule, ['filterId','weight','params']) && rule.filterId === t.entryRules[i].filterId && identityHash(rule.params) === identityHash(t.entryRules[i].params) && Number.isFinite(rule.weight) && rule.weight >= t.entryRules[i].weight * .5 && rule.weight <= Math.min(10, t.entryRules[i].weight * 1.5));
      });
      if (!template) throw new Error('参数白名单或冻结搜索范围不匹配');
      const risk = spec.riskRules, cap = template.riskRules;
      if (!['A','S'].includes(risk.minSignalGrade) || (cap.minSignalGrade === 'S' && risk.minSignalGrade !== 'S') || !Number.isInteger(risk.maxLeverage) || risk.maxLeverage < 1 || risk.maxLeverage > cap.maxLeverage || !Number.isFinite(risk.maxPositionPercent) || risk.maxPositionPercent <= 0 || risk.maxPositionPercent > cap.maxPositionPercent) throw new Error('风险参数越界');
      accepted.push({ ...structuredClone(spec), researchOnly: true });
    } catch (error) { rejected.push({ index, reason: error instanceof Error ? error.message : '候选拒绝' }); }
  });
  return { accepted, rejected };
}
export type ResearchTransport = (request: { prompt: string; model: string; maxOutputTokens: number; scanner?: boolean; signal: AbortSignal }) => Promise<{ text: string; inputTokens?: number; outputTokens?: number; providerModel?: string }>;
const liveTransport: ResearchTransport = async request => {
  const config = await readRuntimeLlmConfig();
  if (!config.apiKey) throw new Error('未配置模型凭据');
  const client = request.scanner ? createOpenAIClient(config, (url, init) => {
    if (typeof init?.body !== 'string') throw Error('invalid_request');
    const body = JSON.parse(selectionRequestBody(init.body));
    body.response_format = { type: 'json_object' };
    return fetch(url, { ...init, body: JSON.stringify(body) });
  }) : createOpenAIClient(config);
  const response = await generateText({ model: client.chat(request.model), prompt: request.prompt, maxOutputTokens: request.maxOutputTokens, temperature: 0, maxRetries: 0, abortSignal: request.signal });
  return { text: request.scanner ? selectionResponseText(response, request.model) : response.text, inputTokens: response.usage.inputTokens, outputTokens: response.usage.outputTokens, providerModel: response.response.modelId };
};
export async function ensureResearchTables() {
  const db = experimentDb();
  try { await db.execute('CREATE TABLE IF NOT EXISTS backtest_research_calls (id TEXT PRIMARY KEY, experiment_id TEXT NOT NULL, audit_json TEXT NOT NULL)'); } finally { db.close(); }
}
export async function readResearchAudits(experimentId: string): Promise<ResearchAudit[]> {
  await ensureResearchTables(); const db = experimentDb();
  try { return (await db.execute({ sql: 'SELECT audit_json FROM backtest_research_calls WHERE experiment_id=? ORDER BY id', args: [experimentId] })).rows.map(row => JSON.parse(String(row.audit_json))); } finally { db.close(); }
}
export function researchAuditSummary(audit: ResearchAudit): Omit<ResearchAudit, 'rawResponse'> {
  const { rawResponse: _, prompt: _prompt, sampling: _sampling, ...summary } = audit as ResearchAudit & { prompt?: unknown; sampling?: unknown };
  return summary;
}
export async function runResearchAssistant(request: { experimentId: string; kind: ResearchAudit['kind']; scope: ResearchScope; evidence: Record<string, number>; templates?: BacktestStrategySpec[]; protocol?: ReturnType<typeof researchProtocol>; enabled: boolean;
  scanner?: { prompt: string; validate: (value: unknown) => Pick<ResearchAudit,'findings'|'scannerPlans'> };
}, transport: ResearchTransport = liveTransport): Promise<ResearchAudit> {
  if (request.kind === 'candidates' && request.scope !== 'research') throw new Error('候选生成仅允许研究段，禁止验证结果回流');
  const budget = researchBudget(), templates = request.templates || [];
  const input = { evidence: request.evidence, templates, budget, protocol: request.protocol || null, scope: request.scope, enabled: request.enabled };
  const scanner = request.scanner;
  if (scanner && request.scope !== 'research') throw Error('invalid_scope');
  const inputHash = identityHash(scanner ? { ...input, prompt: scanner.prompt } : input), model = getBacktestEnv('BACKTEST_LLM_MODEL') || (scanner ? (await readRuntimeLlmConfig()).modelName : getBacktestEnv('AI_MODEL_NAME')) || 'deepseek/deepseek-v3.2-exp';
  const id = identityHash({ experimentId: request.experimentId, kind: request.kind, scope: request.scope });
  let audit: ResearchAudit = { id, experimentId: request.experimentId, kind: request.kind, scope: request.scope, inputHash, promptVersion: scanner ? 'scanner-v1' : BACKTEST_RESEARCH_PROMPT_VERSION, model, status: 'running', budget, validationErrors: [] };
  const prompt = scanner?.prompt ?? backtestResearchPrompt(request.kind, input), started = Date.now();
  await ensureResearchTables(); const db = experimentDb();
  try {
    const reserved = await db.execute({ sql: 'INSERT OR IGNORE INTO backtest_research_calls VALUES(?,?,?)', args: [id, request.experimentId, JSON.stringify({ ...audit, prompt, sampling: { temperature: 0, maxOutputTokens: budget.maxOutputTokens } })] });
    if (!reserved.rowsAffected) {
      const existing = JSON.parse(String((await db.execute({ sql: 'SELECT audit_json FROM backtest_research_calls WHERE id=?', args: [id] })).rows[0].audit_json));
      if (existing.inputHash !== inputHash || existing.model !== model || existing.promptVersion !== audit.promptVersion) throw new Error('研究输入或模型已改变，请创建新实验');
      return { ...existing, cached: true, ...(existing.status === 'running' ? { status: 'interrupted', findings: fallbackFindings(request.evidence), accepted: [], validationErrors: ['已有调用未完成，不重试或追加预算'] } : {}) };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    try {
      if (!request.enabled) throw new Error('新增 AI 研究调用关闭，使用规则诊断');
      if (Buffer.byteLength(prompt) > budget.maxInputBytes) throw new Error('输入超预算');
      const response = await Promise.race([transport({ prompt, model, ...(scanner ? { scanner:true } : {}), maxOutputTokens: budget.maxOutputTokens, signal: controller.signal }), new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('模型超时，停止且不重试')); }, budget.timeoutMs); })]);
      audit.rawResponse = response.text.slice(0, 64000);
      audit.rawResponseHash = identityHash(response.text); audit.rawResponseLength = response.text.length; audit.rawResponseTruncated = response.text.length > 64000;
      audit.providerModel = response.providerModel || 'unknown';
      audit.usage = { inputTokens: response.inputTokens ?? null, outputTokens: response.outputTokens ?? null, costUsd: null };
      if (response.text.length > 64000 || (response.outputTokens ?? 0) > budget.maxOutputTokens) throw new Error('模型响应超预算');
      const parsed = JSON.parse(response.text);
      if (scanner) Object.assign(audit, scanner.validate(parsed));
      else if (request.kind === 'diagnosis') audit.findings = validateFindings(parsed, request.evidence);
      else Object.assign(audit, validateResearchCandidates(parsed, templates, budget.maxCandidates));
      audit.status = 'validated';
    } catch (error) {
      audit.status = 'fallback'; audit.validationErrors.push(scanner ? (controller.signal.aborted ? 'timeout' : 'invalid_or_unavailable') : error instanceof Error ? error.message : '模型调用失败');
      audit.findings = request.kind === 'diagnosis' ? fallbackFindings(request.evidence) : undefined; audit.accepted = [];
    } finally { if (timer) clearTimeout(timer); controller.abort(); }
    audit.elapsedMs = Date.now() - started;
    await db.execute({ sql: 'UPDATE backtest_research_calls SET audit_json=? WHERE id=?', args: [JSON.stringify({ ...audit, prompt, sampling: { temperature: 0, maxOutputTokens: budget.maxOutputTokens } }), id] });
    return audit;
  } finally { db.close(); }
}
export function researchProposal(spec: BacktestStrategySpec, templates: BacktestProposal[]): BacktestProposal {
  const base = templates.find(p => p.strategySpec?.family === spec.family && p.strategySpec?.style === spec.style && identityHash(p.strategySpec.entryRules.map(r => [r.filterId, r.params])) === identityHash(spec.entryRules.map(r => [r.filterId, r.params])));
  if (!base) throw new Error('研究模板失效');
  return { ...structuredClone(base), name: `research-${spec.name}`, researchOnly: true, strategySpec: { ...spec, researchOnly: true },
    filters: base.filters.map(f => ({ ...structuredClone(f), weight: spec.entryRules.find(r => r.filterId === f.id)?.weight ?? f.weight })),
    runtime: { ...base.runtime, minSignalGrade: spec.riskRules.minSignalGrade, directOpenMaxLeverage: spec.riskRules.maxLeverage, directOpenMaxPositionPercent: spec.riskRules.maxPositionPercent } };
}
