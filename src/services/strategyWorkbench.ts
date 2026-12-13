import { randomUUID } from 'node:crypto';
import type { Client } from '@libsql/client';
import { loadQuantConfig } from '../quant/storage';
import { quantConfigRevision, WORKBENCH_FIELDS, type QuantConfigPrecondition } from '../quant/configRevision';
import { validateQuantConfig, type QuantConfig } from '../quant/strategies';
import { assertQuantLeverage } from '../quant/leverage';
import { prepareResearchDataset, replayQuantRules } from '../quant/researchReplay';
import { QUANT_RULE_PROFILES } from '../quant/rules';
import { freezeQuantExitRisk } from '../quant/exitPolicy';
import type { OhlcvCandle } from '../backtesting/intelligentBacktest';

// Strategy experiments cannot switch the trading engine/environment or change risk budgets.
export { WORKBENCH_FIELDS } from '../quant/configRevision';
type Draft = { id: string; name: string; symbol: string; baseRevision: string; base: QuantConfig; config: QuantConfig;
  status: 'draft' | 'validated' | 'applied'; createdAt: string; validatedAt?: number; appliedAt?: string; report?: unknown };
const prefix = 'workbench:draft:';
export function createStrategyWorkbench(db: Client, dependencies: {
  save: (config: QuantConfig, precondition: QuantConfigPrecondition) => Promise<QuantConfig>;
  candles: (symbol: string, timeframe: '1m' | '5m' | '15m') => Promise<OhlcvCandle[] | {candles: OhlcvCandle[]; source: {filePath: string; kind: string}} >;
  now?: () => number;
}) {
  const now = dependencies.now || Date.now;
  async function current() {
    const revision = await quantConfigRevision(db), config = await loadQuantConfig(db);
    if (revision !== await quantConfigRevision(db)) throw new Error('配置正在变化，请重试');
    return {config, revision, editableFields: WORKBENCH_FIELDS};
  }
  async function read(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('草稿编号无效');
    const row = (await db.execute({sql:'SELECT value FROM system_config WHERE key=?',args:[prefix+id]})).rows[0];
    if (!row) throw new Error('草稿不存在');
    return {raw:String(row.value), draft:JSON.parse(String(row.value)) as Draft};
  }
  async function replace(id: string, expected: string, draft: Draft) {
    const result = await db.execute({sql:'UPDATE system_config SET value=?,updated_at=? WHERE key=? AND value=?',
      args:[JSON.stringify(draft),new Date(now()).toISOString(),prefix+id,expected]});
    if (result.rowsAffected !== 1) throw new Error('草稿已变化，请刷新');
    return draft;
  }
  function check(draft: Draft) {
    const config = validateQuantConfig(draft.config);
    assertQuantLeverage(config.leverage);
    for (const key of Object.keys(config) as (keyof QuantConfig)[]) {
      if (!WORKBENCH_FIELDS.includes(key as typeof WORKBENCH_FIELDS[number]) && JSON.stringify(config[key]) !== JSON.stringify(draft.base[key]))
        throw new Error(`工作台不允许更改运行模式、环境或风险预算：${key}`);
    }
    return config;
  }
  const differences = (draft: Draft) => WORKBENCH_FIELDS.filter(key=>JSON.stringify(draft.base[key])!==JSON.stringify(draft.config[key]))
    .map(key=>({field:key,before:draft.base[key],after:draft.config[key]}));
  async function fresh(draft: Draft) {
    if (draft.status === 'applied') throw new Error('草稿已应用，不能重复操作');
    if (draft.baseRevision !== await quantConfigRevision(db)) throw new Error('当前配置已变化，请基于最新配置重新建立草稿');
    return check(draft);
  }
  return {
    current,
    async remove(id: string, confirmation: unknown) {
      const {raw,draft}=await read(id);
      if(confirmation!==`DELETE ${id}`)throw new Error('请明确确认删除本草稿');
      if(draft.status==='applied')throw new Error('已应用草稿需保留用于追溯，不能删除');
      const result=await db.execute({sql:'DELETE FROM system_config WHERE key=? AND value=?',args:[prefix+id,raw]});
      if(result.rowsAffected!==1)throw new Error('草稿已变化，请刷新后重试');
      return {id};
    },
    async list() {
      const rows = await db.execute("SELECT value FROM system_config WHERE key LIKE 'workbench:draft:%' ORDER BY updated_at DESC,key DESC LIMIT 20");
      return rows.rows.map(r=>JSON.parse(String(r.value)) as Draft);
    },
    async create(input: unknown) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('草稿格式无效');
      const v = input as Record<string, unknown>;
      if (Object.keys(v).some(k=>!['name','symbol','baseRevision','changes'].includes(k)) ||
          typeof v.name !== 'string' || !v.name.trim() || v.name.length>80 ||
          typeof v.symbol !== 'string' || !/^[A-Z0-9]{2,20}$/.test(v.symbol) ||
          !v.changes || typeof v.changes !== 'object' || Array.isArray(v.changes) ||
          Object.keys(v.changes).some(k=>!WORKBENCH_FIELDS.includes(k as typeof WORKBENCH_FIELDS[number]))) throw new Error('草稿只允许名称、币种和策略选项；不接受风险或执行参数');
      const base = await current();
      if (v.baseRevision !== base.revision) throw new Error('当前配置已变化，请刷新后建立草稿');
      const draft: Draft = {id:randomUUID(),name:v.name.trim(),symbol:v.symbol,baseRevision:base.revision,base:base.config,
        config:validateQuantConfig({...base.config,...v.changes}),status:'draft',createdAt:new Date(now()).toISOString()};
      check(draft);
      await db.execute({sql:'INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)',args:[prefix+draft.id,JSON.stringify(draft),draft.createdAt]});
      return {draft,differences:differences(draft)};
    },
    async validate(id: string) {
      const {raw,draft} = await read(id); await fresh(draft);
      const validated = await replace(id,raw,{...draft,status:'validated',validatedAt:now()});
      return {draft:validated,differences:differences(draft),executionAuthorized:false,
        note:'配置结构校验通过；不代表收益验证通过，不授权下单。应用时继续执行现有环境、杠杆和配置检查。'};
    },
    async backtest(id: string) {
      const {raw,draft} = await read(id); const config = await fresh(draft);
      // Local CSV only: no exchange, model, account, or execution capability is supplied.
      const loaded = await dependencies.candles(draft.symbol,config.timeframe);
      const source=Array.isArray(loaded)?null:loaded.source;
      let data: ReturnType<typeof prepareResearchDataset>;
      try { data = prepareResearchDataset(Array.isArray(loaded)?loaded:loaded.candles,config.timeframe,now()); }
      catch(error){
        if(!source)throw error;
        throw new Error(`回放 ${draft.symbol} ${config.timeframe}（数据文件：${source.filePath}）：${error instanceof Error?error.message:String(error)}。请在回测数据维护中选择相同币种、周期和 CSV 路径后补齐；修复其他周期或文件不会更新此数据源。`);
      }
      const risk = freezeQuantExitRisk({maxHoldingHours:4});
      const results = [];
      for (const strategy of config.strategies) {
        const candidate = await replayQuantRules(data,{...config,strategies:[strategy]},QUANT_RULE_PROFILES.standard,'validation',1,risk);
        const baseline = draft.base.timeframe === config.timeframe && draft.base.strategies.includes(strategy)
          ? await replayQuantRules(data,{...draft.base,strategies:[strategy]},QUANT_RULE_PROFILES.standard,'validation',1,risk) : null;
        results.push({strategy,candidate:candidate.metrics,baseline:baseline?.metrics || null});
      }
      await fresh(draft);
      const report = {kind:'exploratory_rules_replay',source,symbol:draft.symbol,timeframe:config.timeframe,datasetHash:data.hash,bars:data.candles.length,
        from:data.candles[data.splitIndex].timestamp,through:data.candles.at(-1)!.timestamp+data.duration,
        results,executionAuthorized:false,createdAt:new Date(now()).toISOString(),
        limitations:['仅按确定性规则逐个策略回放；不调用 AI，不模拟多策略组合竞争。',
          '使用本地已收盘 CSV；包含配置手续费、滑点和冻结硬止损，不含历史资金费、盘口、交易所数量约束及动态保护监控。',
          '同根 K 线路径采用止损优先；重复使用的历史数据不构成独立样本外验证。',
          '切换周期或新增策略时无同窗口基线；回测仅供探索，不自动晋升策略或授权交易。']};
      return replace(id,raw,{...draft,report});
    },
    async apply(id: string, confirmation: unknown) {
      const {raw,draft} = await read(id); const config = await fresh(draft);
      if (confirmation !== `APPLY ${id}`) throw new Error('请明确确认应用本草稿');
      if (draft.status !== 'validated' || !Number.isFinite(draft.validatedAt) || !draft.validatedAt || now()-draft.validatedAt>=30*60000 || now()<draft.validatedAt)
        throw new Error('请在应用前重新校验草稿（校验有效期 30 分钟）');
      const applied: Draft = {...draft,status:'applied',appliedAt:new Date(now()).toISOString()};
      await dependencies.save(config,{revision:draft.baseRevision,validatedAt:draft.validatedAt,expiresAt:draft.validatedAt+30*60000,
        draft:{key:prefix+id,expected:raw,applied:JSON.stringify(applied)}});
      return {draft:applied,executionAuthorized:false};
    },
  };
}
