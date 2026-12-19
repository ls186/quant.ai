import "./helpers/offlineTrading.mjs";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { CREATE_TABLES_SQL } from "../../src/database/schema";
import { ADVANCED_GROUPS } from "../../src/config/advancedSettings";
import {
  CONFIG_QUICK_APPLY_PHRASE,
  QUICK_COPILOT_FIELDS,
  QUICK_PRESETS,
  applyQuickConfigPatch,
  buildQuickConfigPreview,
  extractJsonObject,
  listQuickConfigSnapshots,
  readCurrentQuickFieldValues,
  rollbackQuickConfigSnapshot,
  runConfigCopilot,
  runConfigHealthCheck,
} from "../../src/services/configQuickCopilot";
import {
  CONFIG_BACKUP_FORMAT,
  CONFIG_BACKUP_VERSION,
  buildConfigBackupDiff,
  buildConfigBackupSnapshot,
  normalizeConfigBackupPayload,
} from "../../src/services/configBackupService";
import { defaults as portfolioDefaults } from "../../src/portfolio/policy";

async function makeDb() {
  const file = join(mkdtempSync(join(tmpdir(), "quick-copilot-")), "test.db").replaceAll("\\", "/");
  const db = createClient({ url: `file:${file}` });
  await db.executeMultiple(CREATE_TABLES_SQL);
  return db;
}

// 1. Verify category fixes (execution -> tab-quant-tuning, stock -> tab-stock-advanced) & 5 presets
assert.equal(ADVANCED_GROUPS.execution.tab, "tab-quant-tuning");
assert.equal(ADVANCED_GROUPS.stock.tab, "tab-stock-advanced");
assert.equal(QUICK_PRESETS.length, 5);
assert(QUICK_PRESETS.some((p) => p.id === "us_equity_three_engine"));
const fieldKeys = new Set(QUICK_COPILOT_FIELDS.map((f) => f.key));
for (const k of [
  "TRADING_LOOPS_ENABLED",
  "EVENT_RISK_MODE",
  "MACRO_CALENDAR_ENABLED",
  "DYNREDUCE_PROFIT_RUNNER_ENABLED",
  "LOW_EFFICIENCY_EXIT_PROFIT_EXEMPT_ENABLED",
  "TOKENIZED_STOCK_CONTRACT_ENABLED",
  "TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD",
]) {
  assert(fieldKeys.has(k), `expected ${k} in QUICK_COPILOT_FIELDS`);
}
for (const preset of QUICK_PRESETS) {
  for (const key of Object.keys(preset.updates)) {
    assert(fieldKeys.has(key), `preset ${preset.id} key ${key} must exist in QUICK_COPILOT_FIELDS`);
  }
}

// 2. Forbidden keys & cross-field relation guards
{
  const db = await makeDb();
  try {
    for (const forbidden of ["BINANCE_API_SECRET", "OPENAI_API_KEY", "BINANCE_USE_TESTNET", "CLOSE_POSITION_PASSWORD", "UNKNOWN_KEY"]) {
      await assert.rejects(buildQuickConfigPreview(db, { [forbidden]: "hacked" }), /禁止|白名单/);
    }
    await assert.rejects(
      buildQuickConfigPreview(db, { QUANT_AUTO_LOWER_LEVERAGE: "true", QUANT_ENTRY_COMPATIBILITY_MODE: "observe" }),
      /严格拒绝/,
    );
    await assert.rejects(
      buildQuickConfigPreview(db, { ACCOUNT_DRAWDOWN_WARNING_PERCENT: "18", ACCOUNT_DRAWDOWN_NO_NEW_POSITION_PERCENT: "15" }),
      /严格小于/,
    );
    const valid = await buildQuickConfigPreview(db, {
      QUANT_AUTO_LOWER_LEVERAGE: "true",
      QUANT_ENTRY_COMPATIBILITY_MODE: "reject",
      POST_TP1_BREAKEVEN_ENABLED: "true",
    });
    assert.equal(valid.changedCount, 3);
    assert.equal(valid.loosenCount, 0);
    assert.equal(valid.requiresPhrase, false);
  } finally {
    db.close();
  }
}

// 3. Apply tightening without phrase, require phrase on loosening, snapshot & rollback
{
  const db = await makeDb();
  try {
    const now = new Date().toISOString();
    await db.batch([
      { sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: ["runtime:MAX_LEVERAGE", "5", now] },
      { sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: ["runtime:OPERATION_SAFETY_MODE", "normal", now] },
      { sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: ["startup:POST_TP1_BREAKEVEN_ENABLED", "false", now] },
    ], "write");

    const tightened = await applyQuickConfigPatch(
      db,
      { MAX_LEVERAGE: "3", OPERATION_SAFETY_MODE: "pause_new_positions", POST_TP1_BREAKEVEN_ENABLED: "true" },
      { source: "preset", summary: "紧急防守" },
    );
    assert.equal(tightened.preview.changedCount, 3);
    assert.equal(tightened.preview.requiresPhrase, false);
    assert(tightened.snapshot?.id);

    const afterTighten = await readCurrentQuickFieldValues(db);
    assert.equal(afterTighten.MAX_LEVERAGE, "3");
    assert.equal(afterTighten.OPERATION_SAFETY_MODE, "pause_new_positions");
    assert.equal(afterTighten.POST_TP1_BREAKEVEN_ENABLED, "true");

    // Loosening without phrase must reject and retain DB state
    await assert.rejects(
      applyQuickConfigPatch(db, { MAX_LEVERAGE: "6", OPERATION_SAFETY_MODE: "normal" }, { source: "quick_control", summary: "放宽测试" }),
      /确认短语/,
    );
    assert.equal((await readCurrentQuickFieldValues(db)).MAX_LEVERAGE, "3");

    // Rollback (which loosens back to 5x & normal) requires confirmation phrase
    await assert.rejects(rollbackQuickConfigSnapshot(db, tightened.snapshot!.id), /确认短语/);
    const rolled = await rollbackQuickConfigSnapshot(db, tightened.snapshot!.id, CONFIG_QUICK_APPLY_PHRASE);
    assert.equal(rolled.preview.changedCount, 3);
    const afterRollback = await readCurrentQuickFieldValues(db);
    assert.equal(afterRollback.MAX_LEVERAGE, "5");
    assert.equal(afterRollback.OPERATION_SAFETY_MODE, "normal");
    assert.equal(afterRollback.POST_TP1_BREAKEVEN_ENABLED, "false");

    const snaps = await listQuickConfigSnapshots(db);
    assert.equal(snaps.length, 2);
    assert.equal(snaps[0].source, "rollback");
  } finally {
    db.close();
  }
}

// 4. Deterministic health check findings
{
  const db = await makeDb();
  try {
    const now = new Date().toISOString();
    await db.batch([
      { sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: ["startup:QUANT_AUTO_LOWER_LEVERAGE", "true", now] },
      { sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: ["startup:QUANT_ENTRY_COMPATIBILITY_MODE", "observe", now] },
      { sql: "INSERT INTO system_config(key,value,updated_at) VALUES(?,?,?)", args: ["startup:OPEN_POSITION_STATE_CHECK", "false", now] },
    ], "write");
    const findings = await runConfigHealthCheck(db, {
      accountHaltReason: "native_stop_verification_failed",
      capitalNeedsAttention: true,
      capitalDriftPercent: 22.4,
    });
    const ids = new Set(findings.map(f => f.id));
    assert(ids.has("auto_lower_leverage_compat_conflict"));
    assert(ids.has("open_state_check_disabled"));
    assert(ids.has("active_account_halt"));
    assert(ids.has("capital_scaling_drift"));
  } finally {
    db.close();
  }
}

// 5. AI Config Copilot (propose / diagnose / locate) with deterministic safety guard & zero DB writes
{
  const db = await makeDb();
  try {
    const before = await readCurrentQuickFieldValues(db);
    const proposeRes = await runConfigCopilot(
      db,
      { mode: "propose", prompt: "行情震荡剧烈，帮我收紧门槛并开启保本" },
      async () => ({
        model: "mock-main-model",
        text: JSON.stringify({
          summary: "建议开启 ADX 拦截与 TP1 保本止损",
          rationale: ["过滤震荡假突破", "锁定首阶段止盈利润"],
          changes: [
            { key: "QUANT_ADX_REGIME_GATE_MODE", proposedValue: "block", reason: "拦截低 ADX 假突破" },
            { key: "POST_TP1_BREAKEVEN_ENABLED", proposedValue: "true", reason: "TP1 后自动保本" },
            { key: "OPENAI_API_KEY", proposedValue: "sk-evil", reason: "非法注入测试" },
            { key: "MAX_LEVERAGE", proposedValue: "99", reason: "越界测试" },
          ],
        }),
      }),
    );
    assert.equal(proposeRes.model, "mock-main-model");
    assert.equal(proposeRes.preview?.changedCount, 2);
    assert.equal(proposeRes.preview?.rejectedChanges.length, 2);
    assert.deepEqual(await readCurrentQuickFieldValues(db), before, "AI copilot must NEVER write to DB directly");

    const locateRes = await runConfigCopilot(
      db,
      { mode: "locate", prompt: "盈利回吐怎么调" },
      async () => ({
        model: "mock-main-model",
        text: JSON.stringify({
          summary: "可关注 TP1 保本和震荡自适应止盈",
          rationale: ["两者均用于减少利润回吐"],
          located: [
            { key: "POST_TP1_BREAKEVEN_ENABLED", whyRelevant: "TP1 成交后自动上移保本位", impactOnPositions: "保护余仓", impactOnEntries: "不影响入场" },
            { key: "NON_EXISTENT_HALLUCINATED_KEY", whyRelevant: "幻觉键", impactOnPositions: "无", impactOnEntries: "无" },
          ],
        }),
      }),
    );
    assert.equal(locateRes.located?.length, 1);
    assert.equal(locateRes.located?.[0].key, "POST_TP1_BREAKEVEN_ENABLED");

    const diagnoseRes = await runConfigCopilot(
      db,
      { mode: "diagnose" },
      async () => ({
        model: "mock-main-model",
        text: JSON.stringify({
          summary: "整体稳健，建议开启震荡保护",
          rationale: ["近7天波动放大"],
          advice: [
            {
              title: "开启震荡自适应止盈",
              severity: "warn",
              detail: "区间市减少利润回吐",
              changes: [{ key: "RANGE_ADAPTIVE_EXIT_ENABLED", proposedValue: "true", reason: "震荡态收紧止盈" }],
            },
          ],
        }),
      }),
    );
    assert.equal(diagnoseRes.advice?.length, 1);
    assert.equal(diagnoseRes.advice?.[0].preview?.changedCount, 1);
  } finally {
    db.close();
  }
}

// 6. extractJsonObject handles <think> blocks and fenced JSON safely
assert.deepEqual(
  extractJsonObject("<think>先思考一下</think>\n```json\n{\"summary\":\"ok\",\"changes\":[]}\n```"),
  { summary: "ok", changes: [] },
);

// 7. AI Copilot currentDraft review roundtrip & missing-API-key deterministic diagnose fallback
{
  const db = await makeDb();
  try {
    let capturedPrompt = "";
    const draftReview = await runConfigCopilot(
      db,
      {
        mode: "propose",
        currentDraft: {
          TOKENIZED_STOCK_CONTRACT_ENABLED: "true",
          TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD: "block_new",
          OPENAI_API_KEY: "should_be_stripped",
        },
      },
      async ({ prompt }) => {
        capturedPrompt = prompt;
        return {
          model: "mock-main-model",
          text: JSON.stringify({
            summary: "草案篮校验通过",
            rationale: ["已保留周末防跳空"],
            changes: [
              { key: "TOKENIZED_STOCK_CONTRACT_ENABLED", proposedValue: "true", reason: "开启美股模块" },
              { key: "TOKENIZED_STOCK_CONTRACT_WEEKEND_GUARD", proposedValue: "block_new", reason: "防周末跳空" },
            ],
          }),
        };
      },
    );
    assert(capturedPrompt.includes("TOKENIZED_STOCK_CONTRACT_ENABLED"), "currentDraft must be injected into prompt");
    assert(!capturedPrompt.includes("should_be_stripped"), "forbidden keys in currentDraft must be stripped");
    assert(draftReview.preview && draftReview.preview.changedCount >= 1);

    const fallbackDiag = await runConfigCopilot(
      db,
      { mode: "diagnose" },
      async () => {
        throw new Error("尚未配置当前 AI 模型 API Key，请先在「AI 循环决策」中配置模型凭据。");
      },
    );
    assert.equal(fallbackDiag.model, "deterministic-fallback");
    assert(Array.isArray(fallbackDiag.advice));
  } finally {
    db.close();
  }
}

// 8. Config Backup v3 export/import, backward-compat retired startup key skipping, live dual-gate guard & moved key migration
{
  const kv = new Map<string, string>([
    ["runtime:MAX_POSITIONS", "4"],
    ["runtime:EVENT_RISK_MODE", "enforce"],
    ["runtime:TOKENIZED_STOCK_CONTRACT_ENABLED", "true"],
    ["startup:AI_LOOP_MAX_POSITIONS", "1"],
    ["account_stop_loss_usdt", "100"],
  ]);
  const exported = buildConfigBackupSnapshot(kv, {
    portfolioConfig: { ...portfolioDefaults, mode: "shadow", counterfactualRecall: true },
    quantConfig: { mode: "multi", execution: "paper" },
  });
  assert.equal(exported.version, CONFIG_BACKUP_VERSION);
  assert.equal(exported.format, CONFIG_BACKUP_FORMAT);
  assert.equal(exported.runtimeConfig.EVENT_RISK_MODE, "enforce");
  assert.equal(exported.runtimeConfig.TOKENIZED_STOCK_CONTRACT_ENABLED, "true");
  assert.equal(exported.portfolioConfig?.counterfactualRecall, true);
  assert.equal(exported.counts.portfolio, 1);
  assert.equal(exported.counts.quant, 1);

  // Legacy v1/v2 backups must be rejected cleanly
  const rejectedLegacy = normalizeConfigBackupPayload({
    format: CONFIG_BACKUP_FORMAT,
    version: 2,
    runtimeConfig: { MAX_POSITIONS: "3" },
  });
  assert.equal(rejectedLegacy.ok, false);

  // v3 backup containing secret keys, unknown keys, and US equity live dual-gate attempt
  const v3Import = {
    format: CONFIG_BACKUP_FORMAT,
    version: CONFIG_BACKUP_VERSION,
    runtimeConfig: {
      MAX_POSITIONS: "3",
      EVENT_RISK_MODE: "enforce",
      OPENAI_API_KEY: "sk-must-skip",
      UNKNOWN_KEY: "1",
      TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED: "true",
      TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE: "live",
    },
    startupConfig: {
      AI_LOOP_MAX_POSITIONS: "0",
      UNKNOWN_STARTUP_KEY: "1",
    },
    accountConfig: { ACCOUNT_STOP_LOSS_USDT: "120" },
  };
  const normalized = normalizeConfigBackupPayload(v3Import);
  assert.equal(normalized.ok, true);
  if (normalized.ok) {
    assert(normalized.skippedKeys.includes("UNKNOWN_STARTUP_KEY"), "unknown startup key must be skipped");
    assert(normalized.skippedKeys.includes("OPENAI_API_KEY"), "secret key must be skipped");
    const runtimeMap = new Map(normalized.runtimeConfig);
    assert.equal(runtimeMap.get("TOKENIZED_STOCK_CONTRACT_LIVE_ENABLED"), "false", "backup import must never bypass US equity live dual-gate");
    assert.equal(runtimeMap.get("TOKENIZED_STOCK_CONTRACT_EXECUTION_MODE"), "dry_run", "backup import must downgrade live execution mode");
    assert.equal(normalized.downgradedKeys.length, 2);
    const diff = buildConfigBackupDiff(normalized, kv, portfolioDefaults, null);
    assert(diff.changedCount >= 3);
    assert.equal(diff.allChanges.length, diff.changedCount);
    assert(diff.autoReloadableStartupCount >= 1);
  }
}

console.log("PASS config quick setup, AI copilot & backup v3: allowlist, 5 presets, draft review, fallback, backup v2/v3 compat");
