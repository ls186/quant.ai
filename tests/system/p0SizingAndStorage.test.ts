import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createClient } from "@libsql/client";
import { DEFAULT_QUANT_CONFIG, type QuantConfig, type QuantSignal } from "../../src/quant/strategies";
import { allocateQuantRisk } from "../../src/quant/portfolio";
import { quantFilledStopRisk } from "../../src/quant/entryPlan";
import { sizeQuantSimulation } from "../../src/quant/simulationExecution";
import { alignShadowRisk } from "../../src/quant/shadowRiskAlignment";
import { DEFAULT_ENTRY_SIZING, sizingFillRisk } from "../../src/services/entryRiskSizing";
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
  assert.ok(base.monitoringConfig?.atr, "fixture requires a configured ATR profile");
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

  // A later equity snapshot may fund a larger allocation, never a larger loss limit.
  const signal = { ...highVolSignal, riskScale: 1, riskScaleReason: undefined };
  const config = { ...baseConfig, leverage: 1 };
  const fine = { ...instrument, orderSizeMin: 0.001, marketOrderSizeMin: 0.001, marketLotSize: 0.001, lotSize: 0.001 };
  const sizingConfig = { ...DEFAULT_ENTRY_SIZING, enabled: true, costBps: 17 };
  const allocate = (cfg: QuantConfig, entry: number, equity: number) =>
    allocateQuantRisk(signal, cfg, [], entry, 1, 0, undefined, {config: sizingConfig, equity});
  const choice = await selectCompatibleLeverage({
    signal, config, entry: signal.entry, leverage: 1, softEnabled: true, resolution,
    risk: {extremeRoiPercent: -3, maxHoldingHours: 1},
  }, fine, async cfg => allocate(cfg, signal.entry, 500));
  assert.ok(choice.config && choice.allocationConfig);
  const initial = clampQuantAllocation(allocate(choice.allocationConfig, signal.entry, 500), choice.marginCap, choice.riskCap, 1);
  const price = signal.entry * (1 + config.slippageBpsPerSide / 10_000);
  const revised = allocate(choice.allocationConfig, price, 501);
  const original = structuredClone(revised);
  // Exchange execution has its own fresh sizing and fill checks. Its pre-order
  // estimate must retain the same quantity when a later equity read increases.
  for (const execution of ["testnet", "live"] as const) {
    const estimate = clampQuantAllocation(revised, initial.margin, initial.riskBudget, 1, execution);
    assert.equal(estimate.margin, Math.min(revised.margin, initial.margin), execution + " estimate unchanged");
    assert.equal(estimate.riskBudget, initial.riskBudget);
    assert.equal(estimate.sizing, revised.sizing, "exchange estimates keep the original evidence");
  }
  const approved = clampQuantAllocation(revised, initial.margin, initial.riskBudget, 1);
  assert.equal(approved.riskBudget, 1);
  assert.equal(approved.sizing?.approvedRiskUsdt, 1, "rounding must retain the original approval");
  assert.equal(approved.sizing?.margin, approved.margin);
  assert.equal(approved.sizing?.notional, approved.notional);
  assert.equal(approved.sizing?.estimatedLoss, approved.risk);
  assert(approved.risk <= 1 + 1e-10);
  assert.notEqual(approved.sizing?.steps, revised.sizing?.steps);
  assert.deepEqual(revised, original, "rechecks cannot mutate the source allocation");
  const fill = sizeQuantSimulation(fine, price, approved.margin, 1);
  assert.equal(fill.quantity, 1.568);
  assert(quantFilledStopRisk(signal, config, price, fill.quantity) <= initial.riskBudget);
  assert.equal(sizingFillRisk(approved.sizing!, fill.quantity, price), "");
  assert(sizingFillRisk(approved.sizing!, fill.quantity + 0.001, price));
  assert.equal(clampQuantAllocation(revised, initial.margin, 0, 1).margin, 0);
  assert.equal(clampQuantAllocation(revised, revised.margin, 5, 1), revised);
  const smaller = allocate(choice.allocationConfig, price, 490);
  assert.equal(clampQuantAllocation(smaller, initial.margin, initial.riskBudget, 1).sizing?.approvedRiskUsdt, 0.98);

  // The primary's fill is an absolute cap, not another base to multiply by riskScale.
  const primary = sizeQuantSimulation(instrument, highVolSignal.entry, selected.marginCap, selected.config.leverage);
  const environment = "binance:testnet:mock";
  const receipt = { environment, signal: highVolSignal, result: {
    success: true, orderId: "receipt", leverage: 1,
    fillBudget: { status: "recorded", allowed: true, actualMarginUsdt: primary.margin,
      budget: {leverage: 1}, fill: {quantity: primary.quantity, price: highVolSignal.entry} },
  } };
  const shadow = alignShadowRisk(highVolSignal, baseConfig, receipt, environment);
  assert.equal(shadow.evidence.status, "primary_risk_capped");
  assert.equal(shadow.config.leverage, 1);
  assert.equal(shadow.config.marginUsdt, 135, "allocation starts from the unscaled base");
  assert.equal(shadow.marginCap, primary.margin);
  const shadowChoice = await selectCompatibleLeverage({
    signal: highVolSignal, config: shadow.config, entry: highVolSignal.entry, leverage: 1,
    marginCap: shadow.marginCap, softEnabled: true, resolution,
    risk: {extremeRoiPercent: -3, maxHoldingHours: 1},
  }, instrument, async cfg => allocateQuantRisk(highVolSignal, cfg, []));
  assert.ok(shadowChoice.config && shadowChoice.allocationConfig);
  assert.equal(shadowChoice.evidence.originalMarginLimit, primary.margin);
  for (const [cfg, marginCap] of [[shadow.config, shadow.marginCap], [shadowChoice.allocationConfig, shadowChoice.marginCap]] as const) {
    const simulated = clampQuantAllocation(allocateQuantRisk(highVolSignal, cfg, []), marginCap, 1.5, 1);
    assert(Math.abs(simulated.margin - 67.275) < 1e-8);
    assert.equal(simulated.margin, primary.margin);
    const tighter = clampQuantAllocation(allocateQuantRisk(highVolSignal, {...cfg, marginUsdt: 80}, []), marginCap, 1.5, 1);
    assert.equal(tighter.margin, 40, "primary alignment never increases a smaller shadow allocation");
  }
  assert.equal(alignShadowRisk(highVolSignal, baseConfig, receipt, "other").evidence.status, "independent");

  // 52.65 / (58.5 * 0.1) evaluates to 8.999999999999998. A confirmed budget
  // that buys exactly nine contracts must not lose one when applied to the shadow.
  const contractGrid = { ...instrument, lotSize: 1, marketLotSize: 1, orderSizeMin: 1,
    marketOrderSizeMin: 1, quantoMultiplier: 0.1, minNotional: 50 };
  const pair = { ...baseConfig, leverage: 1 };
  const chooseShadow = (marginCap: number) => selectCompatibleLeverage({
    signal, config: pair, entry: 58.5, leverage: 1, marginCap, softEnabled: true, resolution,
    risk: { extremeRoiPercent: -3, maxHoldingHours: 1 },
  }, contractGrid, async cfg => allocateQuantRisk(signal, cfg, []));
  const exact = await chooseShadow(52.65);
  assert.equal(exact.config?.leverage, 1, "a primary cap on the exact contract grid must remain executable");
  assert.equal(exact.evidence.candidates.at(-1)?.sizing?.contracts, 9);
  const confirmed = sizeQuantSimulation(contractGrid, 58.5, 52.65, 1, 52.65);
  assert.equal(confirmed.contracts, 9);
  assert.equal(confirmed.margin, 52.65);
  assert.equal((await chooseShadow(52.64999999999999)).config, null);
  assert.throws(() => sizeQuantSimulation(contractGrid, 58.5, 52.64999999999999, 1, 52.65), /最小值/);
  assert.throws(() => sizeQuantSimulation(contractGrid, 58.5, 100, 1, 52.64999999999999), /最小值/);
  assert.equal(sizeQuantSimulation({ ...contractGrid, marketOrderSizeMax: 7, minNotional: 0 }, 58.5, 100, 1, 52.65).contracts, 7);
  // A pre-order estimate with no matched primary fill must retain the old rounding.
  assert.throws(() => sizeQuantSimulation(contractGrid, 58.5, 52.65, 1), /最小值/);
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
  const parsed = parseArgs(["prune", "--host", "127.0.0.1", "--apply", "--keep-releases", "3"]);
  assert("action" in parsed && "apply" in parsed && "keepReleases" in parsed);
  assert.equal(parsed.action, "prune");
  assert.equal(parsed.apply, true);
  assert.equal(parsed.keepReleases, "3");
  assert.throws(() => parseArgs(["prune", "--host", "127.0.0.1", "--keep-releases", "0"]), /Invalid retention count/);
  assert.throws(() => parseArgs(["deploy", "--host", "127.0.0.1", "--keep-releases", "3"]), /prune/);
  assert.throws(() => parseArgs(["prune", "--host", "127.0.0.1", "--keep-pre", "1"]), /keep-pre/);
  const py = ["python3", "python"].find(cmd => spawnSync(cmd, ["--version"]).status === 0);
  assert.ok(py, "python interpreter required to test scripts/ops/ecs_remote.py");
  const run = spawnSync(py, ["-B", "tests/ecs_remote_test.py"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
}

async function main() {
  await testHighVolSingleHalvingAndClamp();
  testCompactPaperExitObservationReplay();
  await testReportGateMetadataCompaction();
  testDeployBackupPruning();
  console.log("p0SizingAndStorage.test.ts PASS");
}

await main();
