import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createClient } from "@libsql/client";
import { DEFAULT_QUANT_CONFIG, type QuantSignal } from "../../src/quant/strategies";
import { allocateQuantRisk } from "../../src/quant/portfolio";
import { clampQuantAllocation, selectCompatibleLeverage } from "../../src/quant/leverageSelection";
import { advanceExitEvent, initialExitEventState, type ExitEvent } from "../../src/quant/exitEventState";
import { replayExitObservations } from "../../src/quant/exitObservationReplay";
import { trimGateDiagnostics } from "../../src/database/dataRetention";
import { gradeFunnel } from "../../src/scanner/utils/gradeFunnel";
import { readForwardResearch } from "../../src/scanner/utils/forwardResearch";
import { parseArgs } from "../../scripts/deploy-ecs.mjs";
import { getRiskResolutionEvidence, rememberRiskResolution, riskLayer } from "../../src/quant/riskObservation";
import { getStrategyParams, getTradingStrategy } from "../../src/agents/tradingAgent";
import { applyPositionProfileToParams } from "../../src/utils/positionProfiles";

const instrument = {
  orderSizeMin: 0.01,
  orderSizeMax: 80000,
  marketOrderSizeMin: 0.01,
  marketOrderSizeMax: 80000,
  lotSize: 0.01,
  marketLotSize: 0.01,
  quantoMultiplier: 1,
  minNotional: 5,
  leverageMin: 1,
  leverageMax: 50,
};

async function testHighVolSingleHalvingAndClamp() {
  const base = applyPositionProfileToParams(getStrategyParams(getTradingStrategy()), "scalp");
  const effective = {
    ...base,
    stopLoss: { ...base.stopLoss, low: -2.0, mid: -2.0, high: -2.0 },
    monitoringConfig: {
      ...base.monitoringConfig,
      atr: {
        ...base.monitoringConfig.atr,
        highThresholdPercent: 5,
        lowThresholdPercent: 2,
        stopLossFactorHigh: 1.35,
        stopLossFactorLow: 0.9,
      },
    },
  };
  rememberRiskResolution(effective, [riskLayer("caller_strategy_profile", effective)]);
  const resolution = getRiskResolutionEvidence(effective);
  assert.ok(resolution, "expected pure risk resolution evidence");
  const now = Date.now();
  const baseConfig = {
    ...DEFAULT_QUANT_CONFIG,
    mode: "multi" as const,
    execution: "paper" as const,
    leverage: 2,
    marginUsdt: 135,
    maxTradeLossUsdt: 3,
    maxPortfolioLossUsdt: 10,
    maxDailyLossUsdt: 10,
    maxCorrelatedLossUsdt: 10,
    maxSideNotionalUsdt: 500,
    feeBpsPerSide: 5,
    slippageBpsPerSide: 2,
    maxSpreadBps: 3,
  };

  // Case A: High-volatility riskScale=0.5 with leverage auto-lowered 2x -> 1x.
  // Before the fix, margin was halved 4x (135 -> 67.5 -> 33.75 -> 16.875 -> 8.4375).
  const highVolSignal: QuantSignal = {
    symbol: "SOL",
    strategy: "range_reversion",
    version: 2,
    ruleProfile: "standard",
    side: "long",
    entry: 58.5,
    stopPct: 0.009, // ~0.9% stop: fails 2x soft ATR compatibility, passes 1x
    targetPct: 0.025,
    barClose: now - 1000,
    expiresAt: now + 60_000,
    maxHoldingHours: 1,
    regime: "range",
    edgeBps: 200,
    riskScale: 0.5,
    riskScaleReason: "高波动",
    reason: "test-high-vol",
  };
  const selected = await selectCompatibleLeverage(
    {
      signal: highVolSignal,
      config: baseConfig,
      entry: 58.5,
      leverage: 2,
      risk: { extremeRoiPercent: -3, maxHoldingHours: 1 },
      softEnabled: true,
      resolution,
    },
    instrument,
    async (cfg) => allocateQuantRisk(highVolSignal, cfg, [], 58.5, cfg.leverage),
  );
  assert.ok(selected.config && selected.allocationConfig, `expected compatible 1x candidate: ${JSON.stringify(selected.evidence.candidates)}`);
  assert.equal(selected.evidence.selectedLeverage, 1);
  assert.equal(selected.evidence.originalMarginLimit, 67.5, "original 2x margin halved once: 135 * 0.5 = 67.5");
  assert.equal(selected.config.marginUsdt, 67.5, "1x candidate must NOT halve a second time to 33.75");
  assert.equal(selected.config.maxTradeLossUsdt, 1.5, "riskBudget must NOT halve a second time to 0.75");
  assert.equal(selected.allocationConfig.marginUsdt, 135, "allocationConfig keeps unscaled base cap");

  // Simulate runtime's subsequent pre-check + final paper allocation using allocationConfig + clamp.
  const preAlloc = clampQuantAllocation(
    allocateQuantRisk(highVolSignal, selected.allocationConfig, [], 58.5, selected.config.leverage),
    selected.marginCap,
    selected.riskCap,
    selected.config.leverage,
  );
  const finalAlloc = clampQuantAllocation(
    allocateQuantRisk(highVolSignal, selected.allocationConfig, [], 58.51, selected.config.leverage),
    preAlloc.margin,
    preAlloc.riskBudget,
    selected.config.leverage,
  );
  assert.equal(preAlloc.margin, 67.5, "pre-check allocation must remain 67.5 (not 16.875)");
  assert.equal(finalAlloc.margin, 67.5, "final paper allocation must remain 67.5 (not 8.4375)");

  // Case B: When original 2x allocation is risk-capped below 1x raw margin, lowering leverage
  // MUST still clamp strictly to originalMarginLimit (never enlarge margin).
  const riskBoundSignal: QuantSignal = {
    ...highVolSignal,
    stopPct: 0.0095, // 0.95% stays within default 1% maxPriceRisk, fails 2x soft envelope (0.74%), passes 1x (1.48%)
  };
  const selectedBound = await selectCompatibleLeverage(
    {
      signal: riskBoundSignal,
      config: { ...baseConfig, maxTradeLossUsdt: 1.0 }, // scaled cap = 0.50 -> at 2x lossRate~0.0112 => margin ~22.32 (< 1x raw ~44.64)
      entry: 58.5,
      leverage: 2,
      risk: { extremeRoiPercent: -3, maxHoldingHours: 1 },
      softEnabled: true,
      resolution,
    },
    instrument,
    async (cfg) => allocateQuantRisk(riskBoundSignal, cfg, [], 58.5, cfg.leverage),
  );
  assert.ok(selectedBound.config);
  assert.equal(selectedBound.evidence.selectedLeverage, 1);
  assert.ok(
    selectedBound.config.marginUsdt <= selectedBound.evidence.originalMarginLimit + 1e-8,
    `lowering leverage must never enlarge margin: ${selectedBound.config.marginUsdt} > ${selectedBound.evidence.originalMarginLimit}`,
  );
  assert.ok(selectedBound.evidence.originalMarginLimit < 30, "fixture should be risk-capped at 2x");
  assert.ok(
    Math.abs(selectedBound.config.marginUsdt - selectedBound.evidence.originalMarginLimit) < 1e-8,
    "risk-capped 1x candidate should clamp cleanly to originalMarginLimit without double-halving",
  );

  // Case C: Corrupt allocator exceeding base config.marginUsdt fails closed.
  const rejected = await selectCompatibleLeverage(
    {
      signal: highVolSignal,
      config: baseConfig,
      entry: 58.5,
      leverage: 2,
      risk: { extremeRoiPercent: -3, maxHoldingHours: 1 },
      softEnabled: true,
      resolution,
    },
    instrument,
    async (cfg) => {
      if (cfg.leverage === 1) {
        return { margin: 999, notional: 999, risk: 1, riskBudget: 1.5, usedRisk: 0, usedSideNotional: 0, reason: "corrupt" };
      }
      return allocateQuantRisk(highVolSignal, cfg, [], 58.5, cfg.leverage);
    },
  );
  assert.equal(rejected.config, null, "allocator violating base marginUsdt must be rejected");
}

function testCompactPaperExitObservationReplay() {
  const openedAt = 1_798_800_000_000;
  const baseParams = applyPositionProfileToParams(getStrategyParams(getTradingStrategy()), "scalp");
  const compactParams = {
    enableCodeLevelProtection: baseParams.enableCodeLevelProtection,
    leverageMin: baseParams.leverageMin,
    leverageMax: baseParams.leverageMax,
    stopLoss: baseParams.stopLoss,
    trailingStop: baseParams.trailingStop,
    partialTakeProfit: baseParams.partialTakeProfit,
    monitoringConfig: baseParams.monitoringConfig,
  };
  assert.ok(!("description" in compactParams) && !("entryCondition" in compactParams));
  assert.ok(JSON.stringify(compactParams).length < JSON.stringify(baseParams).length * 0.7);

  const policy = {
    protocol: 1 as const,
    side: "long" as const,
    strategyStopPrice: 95,
    hardStopPrice: 90,
    stopPrice: 95,
    targetPrice: 110,
    maxHoldingHours: 2,
    extremeRoiPercent: -10,
  };
  const digest = createHash("sha256").update(JSON.stringify(["100", "101", "102"])).digest("hex");
  const runtimeDigest = "a".repeat(64);
  const makeEvent = (observedAt: number, triggerPrice: number, legacy: boolean): ExitEvent => ({
    positionId: "pos-compact-1",
    openedAt,
    observedAt,
    entry: 100,
    leverage: 1,
    quantity: 1,
    side: "long",
    triggerPrice,
    priceSource: "mark",
    policy,
    expiresAt: openedAt + 7_200_000,
    soft: {
      params: legacy ? baseParams : compactParams,
      enabled: true,
      baseStop: -2,
      extremeStop: -10,
      factors: { stop: 1, trailing: 1, partial: 1 },
      trendScore: 0.7,
      minProfitFloor: 3,
      profitAwareFloor: -0.8,
      trailingPriorityStop: -1.8,
      stopWindowMs: 60_000,
      stopChecks: 2,
      trailingChecks: 3,
      partialChecks: 3,
      peakHoldMs: 120_000,
      minHoldMs: { stop: 30_000, trailing: 180_000, partial: 300_000 },
      cooldownMs: 3_000,
    },
    dynamic: {
      protocol: 1,
      enabled: true,
      score: 0.7,
      directionOk: true,
      threshold: 0.65,
      profitThresholdRelief: 0.15,
      profitRunnerEnabled: false,
      minPnlPct: 0.2,
      allowLoss: false,
      minHoldMs: 300_000,
      cooldownMs: 600_000,
      lossCooldownMs: 900_000,
      checks: 2,
      lossChecks: 3,
      maxAccumulatedPercent: 30,
      minReduce: 5,
      maxReduce: 35,
      baseReducePct: 10,
      minNetPnlUsdt: 1,
      minFeeCoverMultiplier: 3,
      evidence: legacy
        ? { source: "binance:live", observedAt, runtimeDigest, reviewMode: "review_not_required", trendCloses: ["100", "101", "102"], lossCandles: [], lossParameters: {} }
        : { source: "binance:live", observedAt, runtimeDigest, reviewMode: "review_not_required", trendClosesDigest: digest, lossCandles: [], lossParameters: {} },
    },
  });

  const s0 = initialExitEventState("pos-compact-1", openedAt);
  const compactStep = advanceExitEvent(s0, makeEvent(openedAt + 5000, 100.5, false));
  const legacyStep = advanceExitEvent(s0, makeEvent(openedAt + 5000, 100.5, true));
  assert.deepEqual(compactStep, legacyStep, "compact soft/dynamic payloads must produce identical exit state");

  // Mixed legacy + compact rows in the same position must replay deterministically.
  const rows = [
    {
      position_id: "pos-compact-1",
      revision: 1,
      observed_at: openedAt + 5000,
      payload: JSON.stringify({
        event: makeEvent(openedAt + 5000, 100.5, true),
        quote: { exit: 100.5, feeBps: 5 },
        before: s0,
        after: legacyStep.state,
        candidates: legacyStep.candidates,
        selected: null,
        coverage: legacyStep.coverage,
        settlement: null,
      }),
    },
    {
      position_id: "pos-compact-1",
      revision: 2,
      observed_at: openedAt + 10000,
      payload: JSON.stringify({
        event: makeEvent(openedAt + 10000, 101.0, false),
        quote: { exit: 101.0, feeBps: 5 },
        before: legacyStep.state,
        after: advanceExitEvent(legacyStep.state, makeEvent(openedAt + 10000, 101.0, false)).state,
        candidates: advanceExitEvent(legacyStep.state, makeEvent(openedAt + 10000, 101.0, false)).candidates,
        selected: null,
        coverage: advanceExitEvent(legacyStep.state, makeEvent(openedAt + 10000, 101.0, false)).coverage,
        settlement: null,
      }),
    },
  ];
  const replay = replayExitObservations(rows);
  assert.equal(replay.verified, true);
  assert.equal(replay.observationsVerified, 2);
}

async function testReportGateMetadataCompaction() {
  const db = createClient({ url: ":memory:" });
  try {
    const start = Date.now() - 3_600_000;
    await db.executeMultiple(`
      CREATE TABLE scanner_gate_events(id INTEGER PRIMARY KEY, stage TEXT, gate_id TEXT, action TEXT, reason_code TEXT, symbol TEXT, side TEXT, signal_id TEXT, metadata_json TEXT, created_at TEXT);
      CREATE TABLE scanner_gate_shadow_outcomes(gate_event_id INTEGER, reference_at INTEGER, horizon_ms INTEGER, outcome_status TEXT, outcome_return_pct REAL, gate_id TEXT, id INTEGER, symbol TEXT, side TEXT, grade TEXT, score REAL, reference_price REAL, outcome_evidence TEXT, protocol_json TEXT, shadow_rules_json TEXT);
      INSERT INTO scanner_gate_events(id,stage,gate_id,action,reason_code,symbol,side,signal_id,metadata_json,created_at) VALUES
        (1,'aggregator','aggregation_terminal','block','aggregation_reject','BTC','long',NULL,
          '{"candidateEvidence":{"candidateId":"c1","source":{"exchange":"binance","environment":"live","market":"linear_perpetual"}},"aggregationEvidence":{"protocol":1,"scope":"aggregator_only","outcome":"reject","stages":{"grade":{"status":"reject","reason":"low"}}},"extra":"drop"}','${new Date(start).toISOString()}'),
        (2,'aggregator','min_grade_gate','block','below_aggregator_min_grade','ETH','long',NULL,
          '{"gateShadow":{"scoreReachability":{"mode":"layered","marketCapFactor":0.75,"reachable":false,"ceiling":75,"threshold":80}}}','${new Date(start + 1000).toISOString()}'),
        (3,'aggregator','direction_evidence_gate','block','opposing_direction_evidence','SOL','long',NULL,
          '{"unused":"drop"}','${new Date(start + 2000).toISOString()}'),
        (4,'aggregator','aggregation_terminal','pass','aggregation_emitted','BTC','long',NULL,NULL,'${new Date(start + 3000).toISOString()}');
    `);
    const snapshot = async () => [await gradeFunnel(db, start, start + 4000), await readForwardResearch(db, start, start + 4000)];
    const before = await snapshot();
    await trimGateDiagnostics(db, 1);
    const archived = (await db.execute("SELECT id, gate_id, metadata_json FROM scanner_report_gates ORDER BY id")).rows;
    assert.equal(archived.length, 3);
    const terminalMeta = JSON.parse(String(archived[0].metadata_json));
    assert.equal(terminalMeta.candidateEvidence.candidateId, "c1");
    assert.equal(terminalMeta.aggregationEvidence.outcome, "reject");
    assert.equal("scoreReachability" in terminalMeta, false, "terminal rows should omit null scoreReachability");

    const gradeMeta = JSON.parse(String(archived[1].metadata_json));
    assert.equal(gradeMeta.scoreReachability.ceiling, 75);
    assert.equal("candidateEvidence" in gradeMeta, false, "non-terminal rows should omit null candidateEvidence");
    assert.equal("aggregationEvidence" in gradeMeta, false, "non-terminal rows should omit null aggregationEvidence");

    assert.equal(archived[2].metadata_json, null, "non-terminal rows without scoreReachability must store NULL");
    assert.deepEqual(await snapshot(), before, "compacted report gates must preserve gradeFunnel and forwardResearch identically");
  } finally {
    db.close();
  }
}

function testDeployBackupPruning() {
  const parsed = parseArgs(["prune", "--host", "127.0.0.1", "--apply", "--keep-releases", "3", "--keep-pre", "1"]);
  assert.equal(parsed.action, "prune");
  assert.equal(parsed.apply, true);
  assert.equal(parsed.keepReleases, "3");
  assert.equal(parsed.keepPre, "1");
  assert.throws(() => parseArgs(["prune", "--host", "127.0.0.1", "--keep-releases", "0"]), /Invalid retention count/);

  const py = ["python3", "python"].find((cmd) => {
    const r = spawnSync(cmd, ["--version"], { encoding: "utf8" });
    return r.status === 0;
  });
  assert.ok(py, "python interpreter required to test scripts/ops/ecs_remote.py");

  const tempRoot = mkdtempSync(join(tmpdir(), "quant-ecs-prune-"));
  try {
    const deployDir = join(tempRoot, ".deploy");
    const releasesDir = join(deployDir, "releases");
    mkdirSync(releasesDir, { recursive: true });
    const ids = [
      "20261226T000001-00000001",
      "20261227T000001-00000002",
      "20261228T000001-00000003",
      "20261229T000001-00000004",
      "20261230T000001-00000005",
      "20261231T000001-00000006",
      "20270101T000001-00000007",
    ];
    for (let i = 0; i < ids.length; i++) {
      const dir = join(releasesDir, ids[i]);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "release.json"), JSON.stringify({ previous: i > 0 ? ids[i - 1] : "" }));
      writeFileSync(join(dir, "success"), "");
    }
    writeFileSync(join(deployDir, "current-release"), ids[ids.length - 1]);
    writeFileSync(join(deployDir, "lock"), "");
    writeFileSync(join(deployDir, "nginx-20261226T000001-aabbccdd.conf"), "server {}");

    const preDirs = ["pre-old-1", "pre-old-2", "pre-old-3", "pre-latest-4"];
    const baseSec = Math.floor(Date.now() / 1000) - 400;
    for (let i = 0; i < preDirs.length; i++) {
      const dir = join(deployDir, preDirs[i]);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "dummy.bin"), "x".repeat(128));
      const t = baseSec + i * 60;
      utimesSync(dir, t, t);
    }

    const helperDir = resolve(process.cwd(), "scripts", "ops");
    const runPrune = (applyFlag: boolean) => {
      const code = `
import json, sys
sys.path.insert(0, sys.argv[1])
import ecs_remote
res = ecs_remote.prune_deploy_backups(sys.argv[2], keep_releases=5, keep_pre=1, apply=(sys.argv[3] == "1"))
print(json.dumps(res))
`;
      const r = spawnSync(py, ["-c", code, helperDir, tempRoot, applyFlag ? "1" : "0"], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout.trim());
    };

    const preview = runPrune(false);
    assert.equal(preview.status, "preview");
    assert.deepEqual(preview.removed_releases, ids.slice(0, 2));
    assert.deepEqual(preview.removed_pre, ["pre-old-1", "pre-old-2", "pre-old-3"]);
    assert.ok(existsSync(join(releasesDir, ids[0])), "preview must not delete files");

    const applied = runPrune(true);
    assert.equal(applied.status, "pruned");
    assert.deepEqual(applied.removed_releases, ids.slice(0, 2));
    assert.deepEqual(applied.removed_pre, ["pre-old-1", "pre-old-2", "pre-old-3"]);
    assert.ok(!existsSync(join(releasesDir, ids[0])));
    assert.ok(!existsSync(join(releasesDir, ids[1])));
    for (const kept of ids.slice(2)) assert.ok(existsSync(join(releasesDir, kept)), `must keep ${kept}`);
    assert.ok(existsSync(join(deployDir, "pre-latest-4")));
    assert.ok(!existsSync(join(deployDir, "pre-old-1")));
    assert.ok(existsSync(join(deployDir, "current-release")));
    assert.ok(existsSync(join(deployDir, "lock")));
    assert.ok(existsSync(join(deployDir, "nginx-20261226T000001-aabbccdd.conf")));
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  await testHighVolSingleHalvingAndClamp();
  testCompactPaperExitObservationReplay();
  await testReportGateMetadataCompaction();
  testDeployBackupPruning();
  console.log("p0SizingAndStorage.test.ts PASS");
}

await main();
