import type { Client } from "@libsql/client";
import { buildOperationalDiagnostics, type SafetyObservation } from "./operationalDiagnostics";
import { previewDecision, type PreviewRequest } from "./decisionPreview";
import { loadQuantConfig } from "../quant/storage";
import { quantExecutionHistoryBars } from "../quant/strategies";
import { readRuntimeLlmConfig } from "../agents/llmConfig";
import { inspectProviderRetryAt } from "../quant/aiProviderCooldown";
import { pendingQuantOrders } from "../quant/orderJournal";
import { pendingNativeProtections } from "./nativeProtectionJournal";
import { pendingPositionCycleOrders } from "../scanner/utils/pendingPositionCycleOrders";
import { createDecisionPreviewMarket } from "./decisionPreviewMarket";
import { quantSimulationSource } from "../quant/simulationExecution";
import { generateQuantSelection } from "../quant/aiCompletion";
import { withRuntimeConfigSnapshot, assertRuntimeConfigSnapshot } from "../utils/runtimeConfig";
import { readEntryLiquidity } from "./scannerExecutionGuard";
import { quantEnvironment } from "../quant/environment";
import { createHash } from "node:crypto";

export function createOperationalReviewService(db: Client, readSafety: () => Promise<SafetyObservation>) {
  const readModel = async () => (await withRuntimeConfigSnapshot(readRuntimeLlmConfig, db)).value;
  const readEvidence = async () => (await db.execute(`SELECT key,value FROM system_config
    WHERE key LIKE 'runtime:%' OR key LIKE 'quant:provider_cooldown:%'
      OR key IN ('safety:account_halt','safety:native_protection_failure','operation_mode',
        'account_stop_loss_usdt','account_take_profit_usdt','account_max_loss_usdt') ORDER BY key`)).rows;
  async function diagnostics() {
    const observedAt = Date.now();
    const environment = quantEnvironment().id;
    const initial = await readEvidence();
    const [safety, pending, model] = await Promise.allSettled([
      withRuntimeConfigSnapshot(readSafety, db).then(result=>result.value),
      Promise.all([pendingQuantOrders(db),pendingNativeProtections(db),pendingPositionCycleOrders(db)]).then(rows=>rows.reduce((n,r)=>n+r.length,0)),
      Promise.all([readModel(),loadQuantConfig(db)]).then(async ([llm,config]) => ({
        configured:!!llm.apiKey,retryAt:await inspectProviderRetryAt(llm,db),required:config.selection === "ai",fallback:config.aiFallback,
      })),
    ]);
    const final = await readEvidence();
    const savedMode = initial.find(row=>row.key === 'operation_mode')?.value ?? 'market_scanner';
    const consistent = JSON.stringify(initial) === JSON.stringify(final) && environment === quantEnvironment().id &&
      safety.status === "fulfilled" && safety.value.mode === savedMode;
    return buildOperationalDiagnostics({safety:safety.status === "fulfilled" ? safety.value : undefined,
      observedAt, consistent, pendingOrders:pending.status === "fulfilled" ? pending.value : undefined,
      model:model.status === "fulfilled" ? model.value : undefined});
  }
  async function preview(request: PreviewRequest) {
    const environmentId = quantEnvironment().id;
    const source = quantSimulationSource();
    // Bind only public read methods. The runner never receives the exchange object.
    const market = createDecisionPreviewMarket(source);
    const readCandles = market.getFuturesCandles.bind(market);
    const readInfo = market.getContractInfo.bind(market);
    const readBook = market.getOrderBook.bind(market);
    const llm = await readModel();
    const modelIdentity = (v: typeof llm) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
    const originalModel = modelIdentity(llm);
    return previewDecision(request, {
      async capture(symbol) {
        const observedAt = Date.now();
        const safetyDigest = createHash("sha256").update(JSON.stringify(await readEvidence())).digest("hex");
        const captured = await withRuntimeConfigSnapshot(()=>loadQuantConfig(db), db);
        const config = captured.value;
        const [raw,hourly,btc,status] = await Promise.all([
          readCandles(`${symbol}_USDT`,config.timeframe,quantExecutionHistoryBars(config.timeframe)+1), readCandles(`${symbol}_USDT`,"1h",80),
          symbol === "BTC" ? Promise.resolve(undefined) : readCandles("BTC_USDT","1h",80).catch(()=>undefined), diagnostics(),
        ]);
        if (source !== quantSimulationSource() || environmentId !== quantEnvironment().id) throw new Error("预演期间交易环境变化");
        return {observedAt,source,config,configDigest:captured.digest,safetyDigest,raw,hourly,btc:symbol === "BTC" ? hourly : btc,diagnostics:status};
      },
      async quote(symbol,side,reference,config,deviationLimits) {
        const observedAt = Date.now();
        try {
          const instrument = await readInfo(`${symbol}_USDT`);
          const book = await readEntryLiquidity(depth=>readBook(`${symbol}_USDT`,depth),reference,side,{
            ...(deviationLimits ?? { maxDeviationBps: 20 }),maxSpreadBps:config.maxSpreadBps,minDepthUsdt:config.minDepthUsdt,
          },Number(instrument.quantoMultiplier ?? instrument.quanto_multiplier));
          return {observedAt,source,instrument,book};
        } catch { throw new Error("盘口或合约元数据查询失败，候选不可核验"); }
      },
      async complete(prompt,onUsage) {
        if (Date.now() < await inspectProviderRetryAt(llm,db)) throw new Error("模型供应商冷却中");
        return {text:await generateQuantSelection(prompt,llm,globalThis.fetch,onUsage),model:llm.modelName};
      },
      async assertSnapshot(snapshot) {
        await assertRuntimeConfigSnapshot(snapshot.configDigest,db);
        if (snapshot.safetyDigest !== createHash("sha256").update(JSON.stringify(await readEvidence())).digest("hex"))
          throw new Error("预演期间安全状态变化");
        if (source !== quantSimulationSource() || environmentId !== quantEnvironment().id || modelIdentity(await readModel()) !== originalModel)
          throw new Error("运行配置或交易环境变化");
      },
      async audit(id,record) {
        await db.execute({sql:"INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
          args:[`audit:decision-preview:${id}`,JSON.stringify(record),new Date().toISOString()]});
      },
    });
  }
  async function history() {
    const rows = await db.execute(`SELECT key,updated_at,
      CASE WHEN json_valid(value) THEN json_extract(value,'$.request.symbol') END AS symbol,
      CASE WHEN json_valid(value) THEN json_extract(value,'$.status') END AS status,
      CASE WHEN json_valid(value) THEN json_extract(value,'$.model') END AS model
      FROM system_config WHERE key LIKE 'audit:decision-preview:%' ORDER BY updated_at DESC,key DESC LIMIT 20`);
    return rows.rows.map(row=>({id:String(row.key).slice("audit:decision-preview:".length),symbol:row.symbol,status:row.status,model:row.model,updatedAt:row.updated_at}));
  }
  return {diagnostics,preview,history};
}
